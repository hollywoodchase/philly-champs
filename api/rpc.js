import crypto from "crypto";
import { Pool } from "pg";
import { put } from "@vercel/blob";

const dbUrl = new URL(process.env.DATABASE_URL);
dbUrl.searchParams.delete("sslmode");

const pool = new Pool({
  connectionString: dbUrl.toString(),
  ssl: { rejectUnauthorized: false },
  max: 1,
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 5000,
});

const SESSION_SECRET = process.env.SESSION_SECRET || "change-me-in-vercel-env";
const COOKIE_NAME = "philly_sm_session";

// --- Password & Cookie Session Helpers ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored || "").split(":");
  if (!salt || !key) return false;
  const keyBuf = Buffer.from(key, "hex");
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function signSession(payloadObj) {
  const data = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  const expectedSig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(data)
    .digest("base64url");
  if (sig !== expectedSig) return null;
  try {
    return JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function getSessionUser(req) {
  const cookieHeader = req.headers?.cookie || "";
  const match = cookieHeader
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE_NAME}=`));
  if (!match) return null;
  const token = match.slice(COOKIE_NAME.length + 1);
  return verifySession(token);
}

function setSessionCookie(res, payloadObj) {
  const token = signSession(payloadObj);
  const maxAge = 60 * 60 * 24 * 30; // 30 days
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  );
}

// --- RPC Handlers ---
const handlers = {
  async sendContactMessage([formData]) {
    const name = String(formData?.name || "").trim();
    const email = String(formData?.email || "").trim();
    const topic = String(formData?.topic || "General Inquiry").trim();
    const message = String(formData?.message || "").trim();

    if (!name || !email || !message) {
      throw new Error("Please fill out your name, email, and message.");
    }

    if (!process.env.RESEND_API_KEY) {
      throw new Error(
        "Email service is not configured yet (missing RESEND_API_KEY).",
      );
    }

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Philly Champs <onboarding@resend.dev>",
        to: ["dannyjcalise@gmail.com"],
        reply_to: email,
        subject: `[Philly Champs] ${topic} — from ${name}`,
        text: `Name: ${name}\nEmail: ${email}\nTopic: ${topic}\n\nMessage:\n${message}`,
      }),
    });

    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.message || "Failed to send email.");
    }

    return { success: true };
  },
  async getPlayerProfile(_, user) {
    if (!user?.playerId) {
      throw new Error("You must be logged in to view your profile.");
    }

    const playerRes = await pool.query(
      `SELECT p.player_id, p.first_name, p.last_name, p.email, p.photo_url,
              d.division_name
       FROM sm_open_players p
       LEFT JOIN tournament_divisions d ON p.division_id = d.id
       WHERE p.player_id = $1`,
      [user.playerId],
    );

    const p = playerRes.rows[0];
    if (!p) {
      throw new Error("Player profile not found.");
    }

    const matchesRes = await pool.query(
      `SELECT m.match_id, m.round_name, m.score, m.submitted_at,
              w.player_id AS winner_id, w.first_name AS w_first, w.last_name AS w_last,
              l.player_id AS loser_id, l.first_name AS l_first, l.last_name AS l_last
       FROM sm_open_matches m
       JOIN sm_open_players w ON m.winner_id = w.player_id
       JOIN sm_open_players l ON m.loser_id = l.player_id
       WHERE m.winner_id = $1 OR m.loser_id = $1
       ORDER BY m.submitted_at DESC NULLS LAST, m.match_id DESC`,
      [user.playerId],
    );

    const fullName = `${p.first_name || ""} ${p.last_name || ""}`.trim();
    let wins = 0;
    let losses = 0;

    const history = matchesRes.rows.map((m) => {
      const didWin = Number(m.winner_id) === Number(user.playerId);
      if (didWin) wins++;
      else losses++;

      const opponentName = didWin
        ? `${m.l_first || ""} ${m.l_last || ""}`.trim()
        : `${m.w_first || ""} ${m.w_last || ""}`.trim();

      return {
        winner: didWin ? fullName : opponentName,
        opponent: opponentName,
        score: m.score || "",
        date: m.submitted_at
          ? new Date(m.submitted_at).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })
          : m.round_name || "SM Open '27",
      };
    });

    return {
      profile: {
        name: fullName,
        email: p.email || "",
        division: p.division_name || "",
        photo:
          p.photo_url || "https://bulma.io/images/placeholders/128x128.png",
        wins,
        losses,
      },
      history,
    };
  },
  async checkSession(_, user) {
    const smOpenEnded = process.env.SM_OPEN_27_ENDED === "true";

    if (user?.isAdmin) {
      return {
        isLoggedIn: true,
        player: {
          id: 0,
          name: "Tournament Admin",
          email: user.email,
          divisionId: null,
          seedNumber: null,
          isAdmin: true,
          photo: "https://bulma.io/images/placeholders/128x128.png",
        },
        smOpenEnded,
      };
    }

    if (!user?.playerId) {
      return { isLoggedIn: false, player: null, smOpenEnded };
    }

    const { rows } = await pool.query(
      `SELECT player_id, first_name, last_name, email, division_id, seed_number, photo_url
       FROM sm_open_players
       WHERE player_id = $1`,
      [user.playerId],
    );

    const p = rows[0];
    if (!p) {
      return { isLoggedIn: false, player: null, smOpenEnded };
    }

    return {
      isLoggedIn: true,
      player: {
        id: p.player_id,
        name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
        email: p.email,
        divisionId: p.division_id,
        seedNumber: p.seed_number,
        photo:
          p.photo_url || "https://bulma.io/images/placeholders/128x128.png",
      },
      smOpenEnded,
    };
  },

  async loginPlayer([email, password], _, res) {
    const cleanEmail = String(email || "")
      .trim()
      .toLowerCase();
    const cleanPass = String(password || "");
    if (!cleanEmail || !cleanPass) {
      throw new Error("Please enter both your email and password.");
    }

    // Dedicated non-playing Admin login (set ADMIN_EMAIL & ADMIN_PASSWORD in Vercel)
    const adminEmail = String(process.env.ADMIN_EMAIL || "")
      .trim()
      .toLowerCase();
    const adminPass = String(process.env.ADMIN_PASSWORD || "");
    if (
      adminEmail &&
      adminPass &&
      cleanEmail === adminEmail &&
      cleanPass === adminPass
    ) {
      setSessionCookie(res, { playerId: 0, email: cleanEmail, isAdmin: true });
      return {
        message: "Welcome back, Admin!",
        player: {
          id: 0,
          name: "Tournament Admin",
          email: cleanEmail,
          divisionId: null,
          seedNumber: null,
          isAdmin: true,
        },
      };
    }

    // Regular player login
    const { rows } = await pool.query(
      `SELECT player_id, first_name, last_name, email, password_hash, division_id, seed_number
       FROM sm_open_players
       WHERE LOWER(email) = $1`,
      [cleanEmail],
    );

    const player = rows[0];
    if (!player || !verifyPassword(cleanPass, player.password_hash)) {
      throw new Error("Invalid email or password.");
    }

    setSessionCookie(res, { playerId: player.player_id, email: player.email });
    return {
      message: `Welcome back, ${player.first_name}!`,
      player: {
        id: player.player_id,
        name: `${player.first_name} ${player.last_name}`.trim(),
        email: player.email,
        divisionId: player.division_id,
        seedNumber: player.seed_number,
      },
    };
  },

  async logoutPlayer(_, __, res) {
    clearSessionCookie(res);
    return { success: true };
  },

  async registerForStrawberryMansionOpen([formData], _, res) {
    const referralSource =
      String(formData?.referralSource || "").trim() || null;
    const referredBy =
      referralSource === "Friend / Hitting Partner"
        ? String(formData?.referredBy || "").trim() || null
        : null;
    const openingDayFirstMatch = Boolean(formData?.openingDayFirstMatch);
    const ALLOWED_SHIRT_SIZES = new Set(["S", "M", "L", "XL", "XXL"]);
    const wantShirt = Boolean(formData?.wantShirt);
    const rawSize = String(formData?.shirtSize || "")
      .trim()
      .toUpperCase();
    const shirtSize =
      wantShirt && ALLOWED_SHIRT_SIZES.has(rawSize) ? rawSize : null;
    const firstName = String(formData?.firstName || "").trim();
    const lastName = String(formData?.lastName || "").trim();
    const email = String(formData?.email || "")
      .trim()
      .toLowerCase();
    const password = String(formData?.password || "");
    const phoneNumber = String(formData?.phoneNumber || "").trim();
    const divisionId = parseInt(formData?.divisionId, 10);
    const waiverAccepted = Boolean(formData?.waiverAccepted);
    if (!waiverAccepted) {
      throw new Error(
        "You must agree to the Participant Waiver, Media Release, and No-Refund Policy to register.",
      );
    }

    if (
      !firstName ||
      !lastName ||
      !email ||
      !password ||
      !phoneNumber ||
      !divisionId
    ) {
      throw new Error("Please fill out all required fields.");
    }
    if (password.length < 8) {
      throw new Error("Password must be at least 8 characters long.");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existing = await client.query(
        "SELECT 1 FROM sm_open_players WHERE LOWER(email) = $1",
        [email],
      );
      if (existing.rows.length > 0) {
        throw new Error(
          "An account with this email is already registered. Please log in instead.",
        );
      }

      const passwordHash = hashPassword(password);

      const defaultPhoto = "https://bulma.io/images/placeholders/128x128.png";
      let photoUrl =
        typeof formData?.photoUrl === "string" && formData.photoUrl.trim()
          ? formData.photoUrl.trim()
          : defaultPhoto;

      if (
        typeof formData?.photoUrl === "string" &&
        formData.photoUrl.startsWith("data:image/")
      ) {
        const match = formData.photoUrl.match(
          /^data:(image\/\w+);base64,(.+)$/,
        );
        if (match) {
          const contentType = match[1];
          const ext = contentType.split("/")[1] || "jpg";
          const buffer = Buffer.from(match[2], "base64");
          const safeEmail = email.replace(/[^a-z0-9]/gi, "_");

          const blob = await put(
            `avatars/${safeEmail}-${Date.now()}.${ext}`,
            buffer,
            {
              access: "public",
              contentType,
            },
          );
          photoUrl = blob.url;
        }
      }

      const insertResult = await client.query(
        `INSERT INTO sm_open_players (
           first_name,
           last_name,
           email,
           password_hash,
           phone_number,
           division_id,
           photo_url,
           want_shirt,
           shirt_size,
           opening_day_first_match,
           referral_source,
           referred_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING player_id, first_name, last_name, email, division_id, seed_number, want_shirt, shirt_size, opening_day_first_match, referral_source, referred_by`,
        [
          firstName,
          lastName,
          email,
          passwordHash,
          phoneNumber,
          divisionId,
          photoUrl,
          wantShirt,
          shirtSize,
          openingDayFirstMatch,
          referralSource,
          referredBy,
        ],
      );

      await client.query("COMMIT");

      const created = insertResult.rows[0];
      setSessionCookie(res, {
        playerId: created.player_id,
        email: created.email,
      });

      return {
        message:
          "Successfully registered for the Strawberry Mansion Open! Status: Challenger",
        player: {
          id: created.player_id,
          name: `${created.first_name} ${created.last_name}`.trim(),
          email: created.email,
          divisionId: created.division_id,
          seedNumber: created.seed_number,
        },
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  },
  async getAllDivisionLadders() {
    const divRes = await pool.query(
      `SELECT id, division_name
       FROM tournament_divisions
       ORDER BY id ASC`,
    );

    const playersRes = await pool.query(
      `SELECT player_id, division_id, first_name, last_name, photo_url, seed_number, opening_day_first_match
       FROM sm_open_players
       ORDER BY registered_at ASC`,
    );

    const matchesRes = await pool.query(
      `SELECT m.match_id, m.division_id, m.round_name, m.winner_id, m.loser_id, m.score,
              w.first_name AS w_first, w.last_name AS w_last, w.photo_url AS w_photo, w.seed_number AS w_seed,
              l.first_name AS l_first, l.last_name AS l_last, l.photo_url AS l_photo, l.seed_number AS l_seed
       FROM sm_open_matches m
       JOIN sm_open_players w ON m.winner_id = w.player_id
       JOIN sm_open_players l ON m.loser_id = l.player_id
       ORDER BY m.match_id ASC`,
    );

    const categoryMap = {
      1: "Men's Singles • NTRP 3.5",
      2: "Men's Singles • NTRP 4.0",
      3: "Men's Singles • NTRP 4.5",
      4: "Women's Singles • NTRP 3.0",
      5: "Women's Singles • NTRP 3.5",
      6: "Women's Singles • NTRP 4.0",
    };

    const rosterByDiv = new Map();
    for (const r of playersRes.rows) {
      const divId = Number(r.division_id);
      if (!rosterByDiv.has(divId)) rosterByDiv.set(divId, []);
      rosterByDiv.get(divId).push({
        id: r.player_id,
        name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
        photo:
          r.photo_url || "https://bulma.io/images/placeholders/128x128.png",
        seed: r.seed_number,
        openingDayFirstMatch: Boolean(r.opening_day_first_match),
      });
    }

    const matchesByDiv = new Map();
    for (const m of matchesRes.rows) {
      const divId = Number(m.division_id);
      if (!matchesByDiv.has(divId)) matchesByDiv.set(divId, []);
      matchesByDiv.get(divId).push({
        id: m.match_id,
        roundName: m.round_name,
        winnerId: m.winner_id,
        loserId: m.loser_id,
        winnerName: `${m.w_first || ""} ${m.w_last || ""}`.trim(),
        loserName: `${m.l_first || ""} ${m.l_last || ""}`.trim(),
        winnerPhoto:
          m.w_photo || "https://bulma.io/images/placeholders/128x128.png",
        loserPhoto:
          m.l_photo || "https://bulma.io/images/placeholders/128x128.png",
        winnerSeed: m.w_seed,
        loserSeed: m.l_seed,
        score: m.score || "",
      });
    }

    const fallbackDivisions = [
      { id: 1, division_name: "Men's 3.5" },
      { id: 2, division_name: "Men's 4.0" },
      { id: 3, division_name: "Men's 4.5" },
      { id: 4, division_name: "Women's 3.0" },
      { id: 5, division_name: "Women's 3.5" },
      { id: 6, division_name: "Women's 4.0" },
    ];

    const divs = divRes.rows.length ? divRes.rows : fallbackDivisions;

    return divs.map((d) => {
      const divId = Number(d.id);
      return {
        divisionId: divId,
        divisionName: d.division_name,
        category: categoryMap[divId] || "Singles Ladder",
        roster: rosterByDiv.get(divId) || [],
        matches: matchesByDiv.get(divId) || [],
      };
    });
  },
  async getAdminDivisionDraw([divisionId], user) {
    if (!user?.isAdmin) {
      throw new Error("Admin access required.");
    }

    const divListRes = await pool.query(
      `SELECT id, division_name FROM tournament_divisions ORDER BY id ASC`,
    );
    const divisions = divListRes.rows.map((d) => ({
      id: d.id,
      name: d.division_name,
    }));

    const targetDivId = divisionId
      ? parseInt(divisionId, 10)
      : divisions[0]?.id;

    if (!targetDivId) {
      return { isRegistered: false, divisions };
    }

    const targetDiv = divisions.find((d) => d.id === targetDivId);
    const divisionName = targetDiv ? targetDiv.name : `Division ${targetDivId}`;

    const rosterRes = await pool.query(
      `SELECT first_name, last_name, photo_url, seed_number, opening_day_first_match
       FROM sm_open_players
       WHERE division_id = $1
       ORDER BY registered_at ASC`,
      [targetDivId],
    );

    const roster = rosterRes.rows.map((r) => ({
      name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
      photo: r.photo_url || "https://bulma.io/images/placeholders/128x128.png",
      seed: r.seed_number,
      openingDayFirstMatch: Boolean(r.opening_day_first_match),
    }));

    const matchesRes = await pool.query(
      `SELECT m.match_id, m.round_name, m.winner_id, m.loser_id, m.score,
              w.first_name AS w_first, w.last_name AS w_last, w.photo_url AS w_photo, w.seed_number AS w_seed,
              l.first_name AS l_first, l.last_name AS l_last, l.photo_url AS l_photo, l.seed_number AS l_seed
       FROM sm_open_matches m
       JOIN sm_open_players w ON m.winner_id = w.player_id
       JOIN sm_open_players l ON m.loser_id = l.player_id
       WHERE m.division_id = $1
       ORDER BY m.match_id ASC`,
      [targetDivId],
    );

    const matches = matchesRes.rows.map((m) => ({
      id: m.match_id,
      roundName: m.round_name,
      winnerId: m.winner_id,
      loserId: m.loser_id,
      winnerName: `${m.w_first || ""} ${m.w_last || ""}`.trim(),
      loserName: `${m.l_first || ""} ${m.l_last || ""}`.trim(),
      winnerPhoto:
        m.w_photo || "https://bulma.io/images/placeholders/128x128.png",
      loserPhoto:
        m.l_photo || "https://bulma.io/images/placeholders/128x128.png",
      winnerSeed: m.w_seed,
      loserSeed: m.l_seed,
      score: m.score || "",
    }));

    return {
      isRegistered: true,
      isAdminView: true,
      divisions,
      divisionId: targetDivId,
      divisionName,
      roster,
      matches,
    };
  },

  async getTournamentRegistrationStatus(_, user) {
    if (!user?.playerId) return { isRegistered: false };

    const regRes = await pool.query(
      `SELECT p.division_id, d.division_name, p.seed_number
       FROM sm_open_players p
       JOIN tournament_divisions d ON p.division_id = d.id
       WHERE p.player_id = $1`,
      [user.playerId],
    );
    if (!regRes.rows[0]) return { isRegistered: false };

    const {
      division_id: divisionId,
      division_name: divisionName,
      seed_number: seedNumber,
    } = regRes.rows[0];

    const rosterRes = await pool.query(
      `SELECT first_name, last_name, photo_url, seed_number, opening_day_first_match
   FROM sm_open_players
   WHERE division_id = $1
   ORDER BY registered_at ASC`,
      [divisionId],
    );

    const roster = rosterRes.rows.map((r) => ({
      name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
      photo: r.photo_url || "https://bulma.io/images/placeholders/128x128.png",
      seed: r.seed_number,
      openingDayFirstMatch: Boolean(r.opening_day_first_match),
    }));

    const matchesRes = await pool.query(
      `SELECT m.match_id, m.round_name, m.winner_id, m.loser_id, m.score,
              w.first_name AS w_first, w.last_name AS w_last, w.photo_url AS w_photo, w.seed_number AS w_seed,
              l.first_name AS l_first, l.last_name AS l_last, l.photo_url AS l_photo, l.seed_number AS l_seed
       FROM sm_open_matches m
       JOIN sm_open_players w ON m.winner_id = w.player_id
       JOIN sm_open_players l ON m.loser_id = l.player_id
       WHERE m.division_id = $1
       ORDER BY m.match_id ASC`,
      [divisionId],
    );

    const matches = matchesRes.rows.map((m) => ({
      id: m.match_id,
      roundName: m.round_name,
      winnerId: m.winner_id,
      loserId: m.loser_id,
      winnerName: `${m.w_first || ""} ${m.w_last || ""}`.trim(),
      loserName: `${m.l_first || ""} ${m.l_last || ""}`.trim(),
      winnerPhoto:
        m.w_photo || "https://bulma.io/images/placeholders/128x128.png",
      loserPhoto:
        m.l_photo || "https://bulma.io/images/placeholders/128x128.png",
      winnerSeed: m.w_seed,
      loserSeed: m.l_seed,
      score: m.score || "",
    }));

    return {
      isRegistered: true,
      divisionId,
      divisionName,
      seedNumber,
      roster,
      matches,
    };
  },

  async getSmOpenMatchFormData([divisionId], user) {
    const currentUserId = user?.playerId || 0;

    const divRes = await pool.query(
      `SELECT id, division_name
       FROM tournament_divisions
       ORDER BY id ASC`,
    );
    const divisions = divRes.rows.map((d) => ({
      id: d.id,
      name: d.division_name,
    }));

    const parsedDivId = divisionId ? parseInt(divisionId, 10) : NaN;
    let playersRes = { rows: [] };

    if (!Number.isNaN(parsedDivId)) {
      playersRes = await pool.query(
        `SELECT player_id, first_name, last_name
         FROM sm_open_players
         WHERE division_id = $1 AND player_id != $2
         ORDER BY first_name ASC, last_name ASC`,
        [parsedDivId, currentUserId],
      );
    }

    const players = playersRes.rows.map((p) => ({
      id: p.player_id,
      name: `${p.first_name || ""} ${p.last_name || ""}`.trim(),
    }));

    return { divisions, players };
  },

  async submitMatchFromWeb([formData], user) {
    if (!user?.playerId) {
      throw new Error("You must be logged in to submit a match score.");
    }

    const winnerId = user.playerId;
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
      [divisionId, roundName, winnerId, loserId, score, description || null],
    );

    return "Strawberry Mansion Open match score recorded!";
  },
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { fn, args = [] } = req.body || {};
    if (!fn || !handlers[fn]) {
      return res.status(400).json({ error: `Unknown RPC method: ${fn}` });
    }

    const user = getSessionUser(req);
    const data = await handlers[fn](Array.isArray(args) ? args : [], user, res);
    return res.status(200).json({ data });
  } catch (err) {
    console.error("RPC error:", err);
    return res
      .status(500)
      .json({ error: err.message || "Internal server error" });
  }
}
