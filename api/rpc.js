import { Pool } from "pg";
import { OAuth2Client } from "google-auth-library";

const dbUrl = new URL(process.env.DATABASE_URL);
dbUrl.searchParams.delete("sslmode");

const pool = new Pool({
  connectionString: dbUrl.toString(),
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
});

const oauthClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

async function getVerifiedEmail(idToken) {
  if (!idToken) return null;
  const ticket = await oauthClient.verifyIdToken({
    idToken,
    audience: process.env.GOOGLE_CLIENT_ID,
  });
  const payload = ticket.getPayload();
  return payload?.email ? payload.email.toLowerCase() : null;
}

function parseDurationToMinutes(input) {
  if (!input) return 0;
  const str = String(input).toLowerCase().trim();
  let totalMinutes = 0;

  // Pattern 1: "2h 30m" or "1.5 hours"
  const hourMatch = str.match(/(\d+(\.\d+)?)\s*h/);
  const minMatch = str.match(/(\d+)\s*m/);
  if (hourMatch) totalMinutes += parseFloat(hourMatch[1]) * 60;
  if (minMatch) totalMinutes += parseInt(minMatch[1], 10);

  // Pattern 2: Raw number (e.g., "120") assumed to be minutes
  if (totalMinutes === 0 && /^\d+$/.test(str)) {
    totalMinutes = parseInt(str, 10);
  }

  // Pattern 3: "2 hours" without 'h' shortcut
  if (totalMinutes === 0 && str.includes("hour")) {
    const hourOnly = str.match(/(\d+(\.\d+)?)/);
    if (hourOnly) totalMinutes = parseFloat(hourOnly[1]) * 60;
  }

  return Math.round(totalMinutes);
}

const handlers = {
    async getLeaderboardData() {
    const { rows } = await pool.query(
      `SELECT
         l.league_id,
         l.league_name,
         p.player_id,
         p.first_name,
         p.last_name,
         p.phone_number,
         COALESCE(p.wins, 0)::int AS wins,
         COALESCE(p.losses, 0)::int AS losses
       FROM player_leagues pl
       JOIN leagues l ON pl.league_id = l.league_id
       JOIN players p ON pl.player_id = p.player_id
       ORDER BY l.league_name ASC, COALESCE(p.wins, 0) DESC, p.first_name ASC`
    );

    const grouped = {};
    for (const row of rows) {
      if (!grouped[row.league_name]) {
        grouped[row.league_name] = [];
      }
      grouped[row.league_name].push(row);
    }
    return grouped;
  },

  async getPlayerProfile([queryOrEmail], email) {
    const lookup = queryOrEmail && String(queryOrEmail).trim()
      ? String(queryOrEmail).trim()
      : email;

    if (!lookup) {
      return {
        profile: {
          name: "Guest Player",
          email: "",
          photo: "https://bulma.io/images/placeholders/128x128.png",
          wins: 0,
          losses: 0,
          joinedLeagues: [],
        },
        history: [],
      };
    }

    const playerRes = await pool.query(
      `SELECT player_id, first_name, last_name, email, photo_url,
              COALESCE(wins, 0)::int AS wins,
              COALESCE(losses, 0)::int AS losses
       FROM players
       WHERE LOWER(email) = LOWER($1)
          OR CONCAT(first_name, ' ', last_name) ILIKE $2
          OR first_name ILIKE $2
          OR last_name ILIKE $2
       ORDER BY player_id ASC
       LIMIT 1`,
      [lookup, `%${lookup}%`]
    );

    if (!playerRes.rows[0]) {
      return { profile: null, history: [] };
    }

    const p = playerRes.rows[0];
    const leaguesRes = await pool.query(
      "SELECT league_id FROM player_leagues WHERE player_id = $1",
      [p.player_id]
    );

    const matchesRes = await pool.query(
      `SELECT
         m.match_id,
         m.set1_score,
         m.set2_score,
         m.set3_score,
         TO_CHAR(COALESCE(m.played_at, NOW()), 'MM/DD/YYYY') AS match_date,
         CONCAT(w.first_name, ' ', w.last_name) AS winner_name,
         CONCAT(o.first_name, ' ', o.last_name) AS loser_name,
         w.player_id AS winner_id
       FROM matches m
       JOIN players w ON m.player1_id = w.player_id
       JOIN players o ON m.player2_id = o.player_id
       WHERE m.player1_id = $1 OR m.player2_id = $1
       ORDER BY m.match_id DESC
       LIMIT 20`,
      [p.player_id]
    );

    const history = matchesRes.rows.map((m) => {
      const won = m.winner_id === p.player_id;
      const score = [m.set1_score, m.set2_score, m.set3_score]
        .filter(Boolean)
        .join(", ");
      return {
        winner: m.winner_name.trim(),
        opponent: won ? m.loser_name.trim() : m.winner_name.trim(),
        score,
        date: m.match_date,
      };
    });

    return {
      profile: {
        id: p.player_id,
        name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
        email: p.email || "",
        photo: p.photo_url || "https://bulma.io/images/placeholders/128x128.png",
        wins: p.wins,
        losses: p.losses,
        joinedLeagues: leaguesRes.rows.map((r) => r.league_id),
      },
      history,
    };
  },

  async getMatchData() {
    const { rows } = await pool.query(
      `SELECT
         m.match_id AS id,
         CONCAT(w.first_name, ' ', w.last_name) AS winner,
         CONCAT(l.first_name, ' ', l.last_name) AS opponent,
         TRIM(BOTH ', ' FROM CONCAT_WS(', ', NULLIF(m.set1_score, ''), NULLIF(m.set2_score, ''), NULLIF(m.set3_score, ''))) AS score,
         COALESCE(loc.location_name, 'TBD') AS location,
         TO_CHAR(COALESCE(m.played_at, NOW()), 'MM/DD/YYYY') AS date
       FROM matches m
       JOIN players w ON m.player1_id = w.player_id
       JOIN players l ON m.player2_id = l.player_id
       LEFT JOIN locations loc ON m.location_id = loc.location_id
       ORDER BY m.match_id DESC
       LIMIT 25`
    );
    return rows;
  },

  async getPlayersForDropdown(_, email) {
    return handlers.getMatchFormData([""], email);
  },
  async checkSession(_, email) {
    const clientId = process.env.GOOGLE_CLIENT_ID || null;
    if (!email) return { isNewUser: true, email: null, clientId };
    const { rows } = await pool.query(
      "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [email]
    );
    return { isNewUser: rows.length === 0, email, clientId };
  },

  async searchPlayersAutocomplete([query]) {
    if (!query || !String(query).trim()) return [];
    const term = `%${String(query).trim()}%`;
    const { rows } = await pool.query(
      `SELECT player_id, first_name, last_name, photo_url
       FROM players
       WHERE first_name ILIKE $1 OR last_name ILIKE $1 OR CONCAT(first_name, ' ', last_name) ILIKE $1
       ORDER BY first_name ASC
       LIMIT 5`,
      [term]
    );
    return rows.map((r) => ({
      id: r.player_id,
      name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
      photo: r.photo_url || "https://bulma.io/images/placeholders/128x128.png",
    }));
  },

  async getMatchFormData([selectedLeagueId], email) {
    let currentUserId = 0;
    if (email) {
      const me = await pool.query(
        "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1)",
        [email]
      );
      if (me.rows[0]) currentUserId = me.rows[0].player_id;
    }

    const leaguesRes = await pool.query(
      "SELECT league_id, league_name FROM leagues ORDER BY league_name"
    );
    const leagues = leaguesRes.rows.map((l) => ({
      id: l.league_id,
      name: l.league_name,
    }));

    const parsedLeagueId = selectedLeagueId ? parseInt(selectedLeagueId, 10) : NaN;
    const isStandardCategory = [10, 11, 12].includes(parsedLeagueId);

    let playersRes;
    if (!Number.isNaN(parsedLeagueId) && !isStandardCategory) {
      playersRes = await pool.query(
        `SELECT p.player_id, p.first_name, p.last_name
         FROM player_leagues pl
         JOIN players p ON pl.player_id = p.player_id
         WHERE pl.league_id = $1 AND p.player_id != $2
         ORDER BY p.first_name, p.last_name`,
        [parsedLeagueId, currentUserId]
      );
    } else {
      playersRes = await pool.query(
        `SELECT player_id, first_name, last_name
         FROM players
         WHERE player_id != $1
         ORDER BY first_name, last_name`,
        [currentUserId]
      );
    }

    const players = playersRes.rows.map((p) => ({
      id: p.player_id,
      name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
    }));

    const locRes = await pool.query(
      "SELECT location_id, location_name FROM locations ORDER BY location_name"
    );
    const locations = locRes.rows.map((l) => ({
      id: l.location_id,
      name: l.location_name,
    }));

    return { leagues, players, locations };
  },

  async registerForStrawberryMansionOpen([divisionId], email) {
    if (!email) throw new Error("You must be signed in with Google to register.");
    const divId = parseInt(divisionId, 10);
    if (!divId) throw new Error("Please select a valid division.");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const playerRes = await client.query(
        "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1)",
        [email]
      );
      if (!playerRes.rows[0]) {
        throw new Error("Player profile not found. Please complete initial registration first.");
      }
      const playerId = playerRes.rows[0].player_id;

      const existingRes = await client.query(
        "SELECT 1 FROM tournament_registrations WHERE division_id = $1 AND player_id = $2",
        [divId, playerId]
      );
      if (existingRes.rows.length > 0) {
        await client.query("COMMIT");
        return { message: "You are already registered for this division!" };
      }

      const countRes = await client.query(
        "SELECT COUNT(*)::int AS total FROM tournament_registrations WHERE division_id = $1",
        [divId]
      );
      if ((countRes.rows[0]?.total || 0) >= 16) {
        throw new Error("This division has reached its full 16-player capacity!");
      }

      const champRes = await client.query(
        "SELECT championship_id FROM player_championships WHERE player_id = $1 ORDER BY date_won DESC LIMIT 1",
        [playerId]
      );
      const championshipId = champRes.rows[0]?.championship_id ?? null;
      const champStatus = championshipId ? "Reigning Champion" : "Challenger";

      await client.query(
        `INSERT INTO tournament_registrations (division_id, player_id, championship_id, champ_status)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (division_id, player_id) DO NOTHING`,
        [divId, playerId, championshipId, champStatus]
      );

      await client.query("COMMIT");
      return {
        message: `Successfully registered for the Strawberry Mansion Open! Status: ${champStatus}`,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  },

  async getTournamentRegistrationStatus(_, email) {
    if (!email) return { isRegistered: false };

    const pRes = await pool.query(
      "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1)",
      [email]
    );
    if (!pRes.rows[0]) return { isRegistered: false };
    const playerId = pRes.rows[0].player_id;

    const regRes = await pool.query(
      `SELECT r.division_id, d.division_name, r.champ_status, r.seed_number
       FROM tournament_registrations r
       JOIN tournament_divisions d ON r.division_id = d.id
       WHERE r.player_id = $1
       LIMIT 1`,
      [playerId]
    );
    if (!regRes.rows[0]) return { isRegistered: false };

    const {
      division_id: divisionId,
      division_name: divisionName,
      champ_status: champStatus,
      seed_number: seedNumber,
    } = regRes.rows[0];

    const rosterRes = await pool.query(
      `SELECT p.first_name, p.last_name, p.photo_url, r.champ_status, r.seed_number
       FROM tournament_registrations r
       JOIN players p ON r.player_id = p.player_id
       WHERE r.division_id = $1
       ORDER BY r.registered_at ASC`,
      [divisionId]
    );

    const roster = rosterRes.rows.map((r) => ({
      name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
      photo: r.photo_url || "https://bulma.io/images/placeholders/128x128.png",
      status: r.champ_status,
      seed: r.seed_number,
    }));

    return {
      isRegistered: true,
      divisionId,
      divisionName,
      champStatus,
      seedNumber,
      roster,
    };
  },

  async getSmOpenMatchFormData([divisionId], email) {
    let currentUserId = 0;
    if (email) {
      const me = await pool.query(
        "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1)",
        [email]
      );
      if (me.rows[0]) currentUserId = me.rows[0].player_id;
    }

    const divRes = await pool.query(
      `SELECT id, division_name, gender, ntrp_level
       FROM tournament_divisions
       WHERE tournament_name = 'Strawberry Mansion Open 2027'
       ORDER BY id ASC`
    );
    const divisions = divRes.rows.map((d) => ({
      id: d.id,
      name: d.division_name,
    }));

    const parsedDivId = divisionId ? parseInt(divisionId, 10) : NaN;
    let playersRes;

    if (!Number.isNaN(parsedDivId)) {
      playersRes = await pool.query(
        `SELECT p.player_id, p.first_name, p.last_name
         FROM tournament_registrations r
         JOIN players p ON r.player_id = p.player_id
         WHERE r.division_id = $1 AND p.player_id != $2
         ORDER BY p.first_name ASC, p.last_name ASC`,
        [parsedDivId, currentUserId]
      );
    } else {
      playersRes = { rows: [] };
    }

    const players = playersRes.rows.map((p) => ({
      id: p.player_id,
      name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
    }));

    return { divisions, players };
  },

  async submitMatchFromWeb([formData], email) {
    if (!email) {
      throw new Error("You must be signed in with Google to submit a match score.");
    }

    const me = await pool.query(
      "SELECT player_id FROM players WHERE LOWER(email) = LOWER($1)",
      [email]
    );
    if (!me.rows[0]) {
      throw new Error("Player profile not found.");
    }

    const winnerId = me.rows[0].player_id;
    const divisionId = parseInt(formData.divisionId, 10);
    const loserId = parseInt(formData.loserId, 10);
    const roundName = String(formData.roundName || "").trim();
    const score = String(formData.score || "").trim();
    const description = String(formData.description || "").trim();

    if (!divisionId || !loserId || !roundName || !score) {
      throw new Error("Please fill out Division, Round, Opponent, and Score.");
    }
    if (winnerId === loserId) {
      throw new Error("Winner and opponent cannot be the same player.");
    }

    await pool.query(
      `INSERT INTO sm_open_matches
        (division_id, round_name, winner_id, loser_id, score, description)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [divisionId, roundName, winnerId, loserId, score, description || null]
    );

    return "Strawberry Mansion Open match score recorded!";
  },

  async isAdmin(_, email) {
    const admins = (process.env.ADMIN_EMAILS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return Boolean(email && admins.includes(email.toLowerCase()));
  },
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { fn, args = [], idToken } = req.body || {};
    if (!fn || !handlers[fn]) {
      return res.status(400).json({ error: `Unknown RPC method: ${fn}` });
    }

    const email = await getVerifiedEmail(idToken);
    const data = await handlers[fn](Array.isArray(args) ? args : [], email);
    return res.status(200).json({ data });
  } catch (err) {
    console.error("RPC error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
}