const http = require("http");
const fs = require("fs");
const path = require("path");
const express = require("express");
const nunjucks = require("nunjucks");
const cookieParser = require("cookie-parser");
const crypto = require("crypto");
const { nanoid } = require("nanoid");
const { WebSocketServer } = require("ws");
const { query } = require("./db");

const app = express();

const hash = (d) => crypto.createHash("sha256").update(d).digest("hex");

app.set("view engine", "njk");
nunjucks.configure("views", {
  autoescape: true,
  express: app,
  tags: {
    blockStart: "[%",
    blockEnd: "%]",
    variableStart: "[[",
    variableEnd: "]]",
    commentStart: "[#",
    commentEnd: "#]",
  },
});

app.use(express.json());
app.use(cookieParser());
app.use(express.static("public"));

async function getUserBySessionId(sessionId) {
  if (!sessionId) return null;

  const res = await query(
    "SELECT s.id AS \"sessionId\", u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1",
    [sessionId]
  );
  if (!res.rowCount) return null;

  const row = res.rows[0];
  return { sessionId, user: { id: row.id, username: row.username } };
}

async function getSessionUser(req) {
  const sessionId = req.headers["x-session-id"] || (req.query && req.query.sessionId);
  return getUserBySessionId(sessionId);
}

async function requireAuth(req, res, next) {
  try {
    const session = await getSessionUser(req);
    if (!session) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    req.user = session.user;
    next();
  } catch (err) {
    next(err);
  }
}

app.get("/", async (req, res, next) => {
  try {
    const session = await getUserBySessionId(req.cookies && req.cookies.sessionId);

    if (!session) {
      return res.redirect("/login.html");
    }

    res.render("index", {
      user: { _id: session.user.id, username: session.user.username },
      userToken: session.sessionId,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/signup", async (req, res, next) => {
  try {
    const { username, password } = req.body || {};

    if (!username || !password) {
      return res.json({ error: "Missing credentials" });
    }

    const existing = await query("SELECT 1 FROM users WHERE username = $1", [username]);
    if (existing.rowCount) {
      return res.json({ error: "Username already taken" });
    }

    const user = { id: nanoid(), username, password: hash(password) };
    await query("INSERT INTO users (id, username, password) VALUES ($1, $2, $3)", [
      user.id,
      user.username,
      user.password,
    ]);

    const sessionId = nanoid();
    await query("INSERT INTO sessions (id, user_id) VALUES ($1, $2)", [sessionId, user.id]);

    res.cookie("sessionId", sessionId, { httpOnly: true, path: "/" });
    res.json({ sessionId });
  } catch (err) {
    next(err);
  }
});

app.post("/login", async (req, res, next) => {
  try {
    const { username, password } = req.body || {};

    if (!username || !password) {
      return res.json({ error: "Missing credentials" });
    }

    const found = await query("SELECT id, username, password FROM users WHERE username = $1", [username]);
    const user = found.rows[0];
    if (!user || user.password !== hash(password)) {
      return res.json({ error: "Wrong username or password" });
    }

    const sessionId = nanoid();
    await query("INSERT INTO sessions (id, user_id) VALUES ($1, $2)", [sessionId, user.id]);

    res.cookie("sessionId", sessionId, { httpOnly: true, path: "/" });
    res.json({ sessionId });
  } catch (err) {
    next(err);
  }
});

app.get("/logout", async (req, res, next) => {
  try {
    const sessionId = req.headers["x-session-id"] || (req.query && req.query.sessionId) || (req.cookies && req.cookies.sessionId);
    if (sessionId) {
      await query("DELETE FROM sessions WHERE id = $1", [sessionId]);
    }
    res.clearCookie("sessionId", { path: "/" });
    res.json({});
  } catch (err) {
    next(err);
  }
});

const parseIsActive = (value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
};

const serializeTimer = (row) => {
  const timer = {
    id: row.id,
    description: row.description,
    start: Number(row.start_time),
    isActive: row.is_active,
  };

  if (timer.isActive) {
    timer.progress = Date.now() - timer.start;
  } else {
    timer.end = Number(row.end_time);
    timer.duration = Number(row.duration);
  }

  return timer;
};

async function fetchTimers(userId, isActive) {
  let sql = "SELECT id, description, start_time, end_time, duration, is_active FROM timers WHERE user_id = $1";
  const params = [userId];

  if (isActive !== undefined) {
    sql += " AND is_active = $2";
    params.push(isActive);
  }

  sql += " ORDER BY start_time DESC";

  const result = await query(sql, params);
  return result.rows.map(serializeTimer);
}

app.get("/api/timers", requireAuth, async (req, res, next) => {
  try {
    const isActive = parseIsActive(req.query.isActive);
    res.json(await fetchTimers(req.user.id, isActive));
  } catch (err) {
    next(err);
  }
});

app.post("/api/timers", requireAuth, async (req, res, next) => {
  try {
    const { description } = req.body || {};

    if (typeof description !== "string" || !description.trim()) {
      return res.status(400).json({ error: "Timer description is required" });
    }

    const timer = {
      id: nanoid(),
      userId: req.user.id,
      description: description.trim(),
      startTime: Date.now(),
    };

    await query(
      "INSERT INTO timers (id, user_id, description, start_time, is_active) VALUES ($1, $2, $3, $4, TRUE)",
      [timer.id, timer.userId, timer.description, timer.startTime]
    );

    await broadcastAllTimers(req.user.id);

    res.status(201).json({
      id: timer.id,
      description: timer.description,
      start: timer.startTime,
      isActive: true,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/api/timers/:id/stop", requireAuth, async (req, res, next) => {
  try {
    const found = await query(
      "SELECT id, start_time, is_active FROM timers WHERE id = $1 AND user_id = $2",
      [req.params.id, req.user.id]
    );

    const timer = found.rows[0];
    if (!timer) {
      return res.status(404).json({ error: "Timer not found" });
    }
    if (!timer.is_active) {
      return res.status(400).json({ error: "Timer is already stopped" });
    }

    const start = Number(timer.start_time);
    const end = Date.now();
    const duration = end - start;

    await query("UPDATE timers SET is_active = FALSE, end_time = $2, duration = $3 WHERE id = $1", [
      timer.id,
      end,
      duration,
    ]);

    await broadcastAllTimers(req.user.id);

    res.json({ id: timer.id, isActive: false, end, duration });
  } catch (err) {
    next(err);
  }
});

/* eslint-disable-next-line no-unused-vars */
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function send(ws, type, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type, ...payload }));
  }
}

function broadcastToUser(userId, type, payload) {
  for (const client of wss.clients) {
    if (client.userId === userId) {
      send(client, type, payload);
    }
  }
}

async function sendAllTimers(ws) {
  const timers = await fetchTimers(ws.userId);
  send(ws, "all_timers", { timers });
}

async function broadcastAllTimers(userId) {
  const timers = await fetchTimers(userId);
  broadcastToUser(userId, "all_timers", { timers });
}

wss.on("connection", async (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const sessionId = url.searchParams.get("sessionId");

  let session = null;
  try {
    session = await getUserBySessionId(sessionId);
  } catch (err) {
    console.error(err);
  }

  if (!session) {
    ws.close(4001, "Unauthorized");
    return;
  }

  ws.userId = session.user.id;

  try {
    await sendAllTimers(ws);
  } catch (err) {
    console.error(err);
  }
});

setInterval(async () => {
  const userIds = new Set();
  for (const client of wss.clients) {
    if (client.userId) userIds.add(client.userId);
  }

  for (const userId of userIds) {
    try {
      const timers = await fetchTimers(userId, true);
      broadcastToUser(userId, "active_timers", { timers });
    } catch (err) {
      console.error(err);
    }
  }
}, 1000);

const port = process.env.PORT || 3000;

async function ensureSchema() {
  await query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
}

ensureSchema()
  .then(() => {
    server.listen(port, () => {
      console.log(`  Listening on http://localhost:${port}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err.message);
    process.exit(1);
  });
