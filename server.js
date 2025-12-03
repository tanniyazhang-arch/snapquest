const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require('crypto');
const multer = require("multer");
const sqlite3 = require("sqlite3").verbose();

const app = express();
const PORT = 3000;

// EJS setup
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Static files
app.use(express.static(path.join(__dirname, "public")));
app.use(express.urlencoded({ extended: true }));

// Database setup
const db = new sqlite3.Database("./database/snapquest.db");

// Ensure legacy DB has expected columns (migration helper)
function ensureColumn(table, columnDef, callback) {
  const columnName = columnDef.split(' ')[0];
  db.all(`PRAGMA table_info(${table})`, (err, rows) => {
    if (err) {
      console.error('PRAGMA error for', table, err);
      return callback && callback(err);
    }
    const has = rows.some(r => r.name === columnName);
    if (!has) {
      const sql = `ALTER TABLE ${table} ADD COLUMN ${columnDef}`;
      db.run(sql, (alterErr) => {
        if (alterErr) console.error(`Failed to add column ${columnName} to ${table}:`, alterErr);
        else console.log(`Migration: added column ${columnName} to ${table}`);
        if (callback) callback(alterErr);
      });
    } else {
      if (callback) callback(null);
    }
  });
}

// Ensure photos.created_at exists (some older DBs lacked it)
ensureColumn('photos', 'created_at DATETIME DEFAULT CURRENT_TIMESTAMP', (err) => {
  if (err) {
    // Some SQLite versions disallow adding a column with a non-constant default via ALTER TABLE.
    // Try adding the column without the DEFAULT clause, then populate existing rows and add a trigger
    console.log('Retrying migration for photos.created_at without DEFAULT...');
    db.run('ALTER TABLE photos ADD COLUMN created_at DATETIME', (altErr) => {
      if (altErr) {
        console.error('Failed to add column created_at to photos:', altErr);
        return;
      }
      console.log('Migration: added column created_at to photos (no default)');
      // Populate existing rows with current timestamp where missing
      db.run("UPDATE photos SET created_at = datetime('now') WHERE created_at IS NULL", (uErr) => {
        if (uErr) console.error('Failed to populate created_at for existing photos:', uErr);
        else console.log('Migration: populated created_at for existing photos');
      });

      // Create a trigger to ensure future inserts get a timestamp when created_at is not provided
      const trigSql = `
        CREATE TRIGGER IF NOT EXISTS photos_set_created_at
        AFTER INSERT ON photos
        BEGIN
          UPDATE photos SET created_at = datetime('now') WHERE id = new.id AND (created_at IS NULL);
        END
      `;
      db.run(trigSql, (tErr) => {
        if (tErr) console.error('Failed to create photos_set_created_at trigger:', tErr);
        else console.log('Migration: created trigger photos_set_created_at');
      });
    });
  }
});

// Create templates table
db.run(`
  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    photo_count INTEGER NOT NULL,
    layout_config TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// Create locations table
db.run(`
  CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    template_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (template_id) REFERENCES templates (id)
  )
`);

// Create photo_sessions table
db.run(`
  CREATE TABLE IF NOT EXISTS photo_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER,
    template_id INTEGER,
    total_photos INTEGER NOT NULL,
    status TEXT CHECK(status IN ('in_progress', 'completed')) DEFAULT 'in_progress',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME,
    FOREIGN KEY (location_id) REFERENCES locations (id),
    FOREIGN KEY (template_id) REFERENCES templates (id)
  )
`);

// Create photos table with session reference
db.run(`
  CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,
    photo_path TEXT NOT NULL,
    adjusted_path TEXT,
    order_in_session INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES photo_sessions (id)
  )
`);

// Multer (for photo uploads)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, "public/uploads"),
  filename: (req, file, cb) => {
    // create a collision-resistant filename using timestamp + random hex + original extension
    const ext = path.extname(file.originalname) || '.jpg';
    const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    cb(null, name);
  }
});
const upload = multer({ storage });

// Ensure upload directory exists so multer won't fail
try {
  fs.mkdirSync(path.join(__dirname, 'public', 'uploads'), { recursive: true });
} catch (err) {
  console.error('Could not create uploads directory:', err);
}

// ========== ROUTES ==========

/**
 * Home page route
 * GET /
 * Renders the 'home' page where user can enter/select a location.
 */
app.get("/", (req, res) => {
  res.render("home");
});

app.post("/landing", async (req, res) => {
  const { location, latitude, longitude } = req.body;

  // Find nearest location template
  db.get(`
    SELECT l.*, t.name as template_name, t.photo_count
    FROM locations l
    JOIN templates t ON l.template_id = t.id
    WHERE l.name = ? OR (
      ABS(l.latitude - ?) < 0.01 AND 
      ABS(l.longitude - ?) < 0.01
    )
    ORDER BY 
      CASE WHEN l.name = ? THEN 0 ELSE 1 END,
      ABS(l.latitude - ?) + ABS(l.longitude - ?)
    LIMIT 1
  `, [location, latitude, longitude, location, latitude, longitude], 
  async (err, locationData) => {
    if (err) {
      console.error("DB Error:", err);
      return res.status(500).send("Database error");
    }

    let template;
    let templateId;
    
    if (locationData) {
      template = locationData.template_name;
      templateId = locationData.template_id;
    } else {
      // Insert new location and use default template
      template = "classic";
      const defaultTemplate = await new Promise((resolve, reject) => {
        db.get("SELECT id FROM templates WHERE name = 'classic'", (err, row) => {
          if (err) reject(err);
          else resolve(row);
        });
      });
      
      templateId = defaultTemplate ? defaultTemplate.id : 1;
      
      await new Promise((resolve, reject) => {
        db.run(
          "INSERT INTO locations (name, latitude, longitude, template_id) VALUES (?, ?, ?, ?)",
          [location, latitude, longitude, templateId],
          err => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    }

    // Decide which photo flow to use based on the entered location string.
    // If user entered "sas" (case-insensitive), go to the SAS flow; otherwise use classroom flow.
    const locLower = (location || '').toString().trim().toLowerCase();
    const redirectBase = (locLower === 'sas') ? '/photo-sas' : '/photo-classroom';
    const redirectUrl = `${redirectBase}?location=${encodeURIComponent(location || '')}&template=${encodeURIComponent(template || '')}&session_id=new`;
    return res.redirect(redirectUrl);
  });
});

/**
 * Photo session SAS route
 * GET /photo-sas
 *
 * Handles both:
 *  - Retake flow when session_id provided (loads existing photos)
 *  - New session creation when session_id is missing/'new'
 *
 * Query parameters:
 *  - location: location name
 *  - template: template name
 *  - session_id: optional session id or 'new'
 */
app.get("/photo-sas", async (req, res) => {
  const { location, template, session_id } = req.query;

  // If session_id provided (retake), pass it through. Otherwise create a new session now.
  if (session_id && session_id !== 'new') {
    // load existing photos for preview
    db.all("SELECT photo_path, adjusted_path, order_in_session FROM photos WHERE session_id = ? ORDER BY order_in_session", [session_id], (err, rows) => {
      if (err) {
        console.error('Error loading photos for session in /photo-sas:', err);
        // render the sas-specific view
        return res.render('photo-sas', { location, template, sessionId: session_id, totalPhotos: 3, photos: [] });
      }
      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));
      // fetch session total_photos
      db.get('SELECT total_photos FROM photo_sessions WHERE id = ?', [session_id], (err2, srow) => {
        const total = (srow && srow.total_photos) ? srow.total_photos : photos.length || 3;
        // render the sas-specific view
        return res.render('photo-sas', { location, template, sessionId: session_id, totalPhotos: total, photos });
      });
    });
    return;
  }

  try {
    // Find location id if exists
    const locRow = await new Promise((resolve, reject) => {
      db.get('SELECT id FROM locations WHERE name = ?', [location], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    // Find template id by name (fallback to classic)
    const tplRow = await new Promise((resolve, reject) => {
      db.get('SELECT id, photo_count FROM templates WHERE name = ?', [template || 'classic'], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    const tplId = tplRow ? tplRow.id : 1;
    const totalPhotos = tplRow ? tplRow.photo_count : 3;

    const newSessionId = await new Promise((resolve, reject) => {
      db.run('INSERT INTO photo_sessions (location_id, template_id, total_photos) VALUES (?, ?, ?)',
        [locRow ? locRow.id : null, tplId, totalPhotos], function(err) {
          if (err) reject(err);
          else resolve(this.lastID);
        });
    });
    // render the sas-specific view
    res.render('photo-sas', { location, template, sessionId: newSessionId, totalPhotos, photos: [] });
  } catch (err) {
    console.error('Error creating session for /photo-sas:', err);
    res.status(500).send('Error starting session');
  }
});

// ---------------------------------------------------- below this all classroom thing -- //
// Photo session classroom
app.get("/photo-classroom", async (req, res) => {
  const { location, template, session_id } = req.query;

  // If session_id provided (retake), pass it through. Otherwise create a new session now.
  if (session_id && session_id !== 'new') {
    // load existing photos for preview
    db.all("SELECT photo_path, adjusted_path, order_in_session FROM photos WHERE session_id = ? ORDER BY order_in_session", [session_id], (err, rows) => {
      if (err) {
        console.error('Error loading photos for session in /photo-classroom:', err);
        // render the classroom-specific view
        return res.render('photo-classroom', { location, template, sessionId: session_id, totalPhotos: 3, photos: [] });
      }
      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));
      // fetch session total_photos
      db.get('SELECT total_photos FROM photo_sessions WHERE id = ?', [session_id], (err2, srow) => {
        const total = (srow && srow.total_photos) ? srow.total_photos : photos.length || 3;
        // render the classroom-specific view
        return res.render('photo-classroom', { location, template, sessionId: session_id, totalPhotos: total, photos });
      });
    });
    return;
  }

  try {
    // Find location id if exists
    const locRow = await new Promise((resolve, reject) => {
      db.get('SELECT id FROM locations WHERE name = ?', [location], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    // Find template id by name (fallback to classic)
    const tplRow = await new Promise((resolve, reject) => {
      db.get('SELECT id, photo_count FROM templates WHERE name = ?', [template || 'classic'], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    const tplId = tplRow ? tplRow.id : 1;
    const totalPhotos = tplRow ? tplRow.photo_count : 3;

    const newSessionId = await new Promise((resolve, reject) => {
      db.run('INSERT INTO photo_sessions (location_id, template_id, total_photos) VALUES (?, ?, ?)',
        [locRow ? locRow.id : null, tplId, totalPhotos], function(err) {
          if (err) reject(err);
          else resolve(this.lastID);
        });
    });
    // render the classroom-specific view
    res.render('photo-classroom', { location, template, sessionId: newSessionId, totalPhotos, photos: [] });
  } catch (err) {
    console.error('Error creating session for /photo-classroom:', err);
    res.status(500).send('Error starting session');
  }
});
// end of photo SAS

// Generic adjust route (kept for backward compatibility)
app.get("/adjust", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId || sessionId === 'new') {
    return res.render("adjust", { photos: [], location: "Unknown", sessionId: 'new' });
  }

  db.all(
    "SELECT photo_path, adjusted_path FROM photos WHERE session_id = ? ORDER BY order_in_session",
    [sessionId],
    (err, rows) => {
      if (err) {
        console.error('DB Error loading session photos:', err);
        return res.render('adjust', { photos: [], location: 'Unknown', sessionId });
      }

      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));

      db.get(
        `SELECT l.name as location_name FROM photo_sessions s JOIN locations l ON s.location_id = l.id WHERE s.id = ?`,
        [sessionId],
        (err2, locRow) => {
          const location = (locRow && locRow.location_name) ? locRow.location_name : 'Unknown';
          res.render('adjust', { photos, location, sessionId });
        }
      );
    }
  );
});

// --- NEW: explicit classroom adjust route ---
app.get("/adjust-classroom", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId || sessionId === 'new') {
    return res.render("adjust-classroom", { photos: [], location: "Classroom", sessionId: 'new' });
  }

  db.all(
    "SELECT photo_path, adjusted_path FROM photos WHERE session_id = ? ORDER BY order_in_session",
    [sessionId],
    (err, rows) => {
      if (err) {
        console.error('DB Error loading session photos for classroom adjust:', err);
        return res.render('adjust-classroom', { photos: [], location: 'Classroom', sessionId });
      }

      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));

      db.get(
        `SELECT l.name as location_name FROM photo_sessions s JOIN locations l ON s.location_id = l.id WHERE s.id = ?`,
        [sessionId],
        (err2, locRow) => {
          const location = (locRow && locRow.location_name) ? locRow.location_name : 'Classroom';
          res.render('adjust-classroom', { photos, location, sessionId });
        }
      );
    }
  );
});

// --- NEW: explicit sas adjust route ---
app.get("/adjust-sas", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId || sessionId === 'new') {
    return res.render("adjust-sas", { photos: [], location: "SAS", sessionId: 'new' });
  }

  db.all(
    "SELECT photo_path, adjusted_path FROM photos WHERE session_id = ? ORDER BY order_in_session",
    [sessionId],
    (err, rows) => {
      if (err) {
        console.error('DB Error loading session photos for sas adjust:', err);
        return res.render('adjust-sas', { photos: [], location: 'SAS', sessionId });
      }

      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));

      db.get(
        `SELECT l.name as location_name FROM photo_sessions s JOIN locations l ON s.location_id = l.id WHERE s.id = ?`,
        [sessionId],
        (err2, locRow) => {
          const location = (locRow && locRow.location_name) ? locRow.location_name : 'SAS';
          res.render('adjust-sas', { photos, location, sessionId });
        }
      );
    }
  );
});

/**
 * Printing landing (GET)
 * If called with ?sessionId=NN this loads session photos and decides which "save" view to render:
 *  - if the session's template name is 'sas' or the location name is 'sas' => render 'save-sas'
 *  - otherwise render 'save-classroom'
 *
 * If no sessionId provided, renders a generic printing page.
 */
app.get("/printing", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) {
    return res.render("printing", { photos: [], location: null });
  }

  // Load session metadata (template name + location name)
  db.get(
    `SELECT s.id, s.template_id, t.name AS template_name, l.name AS location_name
     FROM photo_sessions s
     LEFT JOIN templates t ON s.template_id = t.id
     LEFT JOIN locations l ON s.location_id = l.id
     WHERE s.id = ?`,
    [sessionId],
    (err, meta) => {
      if (err) {
        console.error("DB error loading session metadata for printing:", err);
        return res.status(500).send("Database error");
      }
      if (!meta) {
        return res.status(404).send("Session not found");
      }

      // Load photos for session
      db.all(
        "SELECT adjusted_path, photo_path FROM photos WHERE session_id = ? ORDER BY order_in_session",
        [sessionId],
        (err2, rows) => {
          if (err2) {
            console.error("DB error loading photos for printing:", err2);
            return res.status(500).send("Database error");
          }
          const photos = (rows || []).map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));

          const templateName = (meta.template_name || "").toString().toLowerCase();
          const locationName = (meta.location_name || "").toString().toLowerCase();

          // Decide view: prefer explicit template name, fallback to location name check
          const isSas = templateName === "sas" || locationName === "sas";
          const view = isSas ? "save-sas" : "save-classroom";

          return res.render(view, { photos, location: meta.location_name || "" });
        }
      );
    }
  );
});

// Save/album options page
// Save page - show final photostrip result for a session if provided
app.get("/save", (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) return res.render('save', { photos: [] });

  db.all(
    "SELECT adjusted_path, photo_path, order_in_session FROM photos WHERE session_id = ? ORDER BY order_in_session",
    [sessionId],
    (err, rows) => {
      if (err) {
        console.error('Error loading final photos:', err);
        return res.render('save', { photos: [] });
      }
      const photos = rows.map(r => (r.adjusted_path && r.adjusted_path.length ? r.adjusted_path : r.photo_path));
      res.render('save', { photos });
    }
  );
});

// Album history page
app.get("/album", (req, res) => {
  // Build album as an array of photostrips from completed sessions
  db.all("SELECT s.id as sessionId, s.created_at as createdAt, l.name as location FROM photo_sessions s LEFT JOIN locations l ON s.location_id = l.id WHERE s.status = 'completed' ORDER BY s.created_at DESC", (err, sessions) => {
    if (err) {
      console.error('Error loading sessions for album:', err);
      return res.render('album', { photos: [] });
    }

    // For each session, load its photos and assemble into photo1/photo2/photo3 fields
    const promises = sessions.map(s => new Promise((resolve) => {
      db.all('SELECT adjusted_path, photo_path, order_in_session FROM photos WHERE session_id = ? ORDER BY order_in_session', [s.sessionId], (err2, rows) => {
        if (err2) {
          console.error('Error loading photos for session', s.sessionId, err2);
          return resolve(null);
        }
        const photos = {};
        rows.forEach(r => {
          const src = (r.adjusted_path && r.adjusted_path.length) ? r.adjusted_path : r.photo_path;
          photos['photo' + r.order_in_session] = src;
        });
        resolve({
          sessionId: s.sessionId,
          location: s.location || 'Unknown',
          createdAt: s.createdAt,
          photo1: photos.photo1 || '',
          photo2: photos.photo2 || '',
          photo3: photos.photo3 || ''
        });
      });
    }));

    Promise.all(promises).then(results => {
      const strips = results.filter(Boolean);
      res.render('album', { photos: strips });
    }).catch(e => {
      console.error('Album assembly failed:', e);
      res.render('album', { photos: [] });
    });
  });
});

// Save photos route (after capture)
app.post("/savePhotos-classroom", upload.array("photos", 3), async (req, res) => {
  const { location, sessionId } = req.body;
  const files = req.files.map(f => "/uploads/" + f.filename);
  // Log uploaded filenames for debugging
  console.log('savePhotos: uploaded files =', req.files.map(f => f.filename));

  try {
    // If no sessionId, create a new session
    let currentSessionId = sessionId;
    if (!currentSessionId) {
      // Get default template
      const template = await new Promise((resolve, reject) => {
        db.get("SELECT id FROM templates WHERE name = 'classic'", (err, row) => {
          if (err) reject(err);
          else resolve(row);
        });
      });

      // Create new session
      const result = await new Promise((resolve, reject) => {
        db.run(
          "INSERT INTO photo_sessions (template_id, total_photos, status) VALUES (?, ?, ?)",
          [template.id, 3, 'in_progress'],
          function(err) {
            if (err) reject(err);
            else resolve(this.lastID);
          }
        );
      });
      currentSessionId = result;
    }

    // Save each photo to the database with session reference
    const insertPhoto = (file, index) => {
      return new Promise((resolve, reject) => {
        db.run(
          "INSERT INTO photos (session_id, photo_path, order_in_session) VALUES (?, ?, ?)",
          [currentSessionId, file, index + 1],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    };

    // Validate that the number of uploaded files matches the session's expected total_photos
    const sessionRow = await new Promise((resolve, reject) => {
      db.get('SELECT total_photos FROM photo_sessions WHERE id = ?', [currentSessionId], (err, row) => {
        if (err) reject(err); else resolve(row);
      });
    });
    const expected = sessionRow ? sessionRow.total_photos : files.length;
    console.log(`savePhotos: session=${currentSessionId} received=${files.length} expected=${expected}`);
    if (files.length !== expected) {
      // If upload count mismatches, remove uploaded files from disk and return error
      console.error(`Expected ${expected} photos but received ${files.length}`);
      // remove uploaded files
      for (const f of req.files) {
        try { fs.unlinkSync(path.join('public', 'uploads', f.filename)); } catch (e) { /* ignore */ }
      }
      return res.status(400).json({ error: 'Incorrect number of photos uploaded' });
    }

    // If retaking (session exists), remove previous photo files and DB rows for this session so we don't append
    if (sessionId) {
      console.log('savePhotos: retake detected, deleting previous photos for session', currentSessionId);
      const oldRows = await new Promise((resolve, reject) => {
        db.all('SELECT photo_path, adjusted_path FROM photos WHERE session_id = ?', [currentSessionId], (err, rows) => {
          if (err) reject(err); else resolve(rows || []);
        });
      });
      for (const r of oldRows) {
        const p = r.photo_path || r.adjusted_path;
        if (p) {
          // p is like "/uploads/abcd.jpg" — build full path under public correctly
          const rel = p.replace(/^\//, '');
          const full = path.join(__dirname, 'public', rel);
          try { fs.unlinkSync(full); } catch (e) { /* ignore missing files */ }
          console.log('Deleted old file for session', currentSessionId, ':', full);
        }
      }

      await new Promise((resolve, reject) => {
        db.run('DELETE FROM photos WHERE session_id = ?', [currentSessionId], (err) => {
          if (err) reject(err); else resolve();
        });
      });
    }

    await Promise.all(files.map((file, index) => insertPhoto(file, index)));

    // Respond with JSON telling the client where to redirect so client-side can navigate
    res.json({ redirect: `/adjust-classroom?sessionId=${currentSessionId}` });
  } catch (err) {
    console.error("DB Error:", err);
    res.status(500).send("Database error");
  }
});

// Save photos route (after capture)
app.post("/savePhotos-sas", upload.array("photos", 3), async (req, res) => {
  const { location, sessionId } = req.body;
  const files = req.files.map(f => "/uploads/" + f.filename);
  // Log uploaded filenames for debugging
  console.log('savePhotos: uploaded files =', req.files.map(f => f.filename));

  try {
    // If no sessionId, create a new session
    let currentSessionId = sessionId;
    if (!currentSessionId) {
      // Get default template
      const template = await new Promise((resolve, reject) => {
        db.get("SELECT id FROM templates WHERE name = 'classic'", (err, row) => {
          if (err) reject(err);
          else resolve(row);
        });
      });

      // Create new session
      const result = await new Promise((resolve, reject) => {
        db.run(
          "INSERT INTO photo_sessions (template_id, total_photos, status) VALUES (?, ?, ?)",
          [template.id, 3, 'in_progress'],
          function(err) {
            if (err) reject(err);
            else resolve(this.lastID);
          }
        );
      });
      currentSessionId = result;
    }

    // Save each photo to the database with session reference
    const insertPhoto = (file, index) => {
      return new Promise((resolve, reject) => {
        db.run(
          "INSERT INTO photos (session_id, photo_path, order_in_session) VALUES (?, ?, ?)",
          [currentSessionId, file, index + 1],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    };

    // Validate that the number of uploaded files matches the session's expected total_photos
    const sessionRow = await new Promise((resolve, reject) => {
      db.get('SELECT total_photos FROM photo_sessions WHERE id = ?', [currentSessionId], (err, row) => {
        if (err) reject(err); else resolve(row);
      });
    });
    const expected = sessionRow ? sessionRow.total_photos : files.length;
    console.log(`savePhotos: session=${currentSessionId} received=${files.length} expected=${expected}`);
    if (files.length !== expected) {
      // If upload count mismatches, remove uploaded files from disk and return error
      console.error(`Expected ${expected} photos but received ${files.length}`);
      // remove uploaded files
      for (const f of req.files) {
        try { fs.unlinkSync(path.join('public', 'uploads', f.filename)); } catch (e) { /* ignore */ }
      }
      return res.status(400).json({ error: 'Incorrect number of photos uploaded' });
    }

    // If retaking (session exists), remove previous photo files and DB rows for this session so we don't append
    if (sessionId) {
      console.log('savePhotos: retake detected, deleting previous photos for session', currentSessionId);
      const oldRows = await new Promise((resolve, reject) => {
        db.all('SELECT photo_path, adjusted_path FROM photos WHERE session_id = ?', [currentSessionId], (err, rows) => {
          if (err) reject(err); else resolve(rows || []);
        });
      });
      for (const r of oldRows) {
        const p = r.photo_path || r.adjusted_path;
        if (p) {
          // p is like "/uploads/abcd.jpg" — build full path under public correctly
          const rel = p.replace(/^\//, '');
          const full = path.join(__dirname, 'public', rel);
          try { fs.unlinkSync(full); } catch (e) { /* ignore missing files */ }
          console.log('Deleted old file for session', currentSessionId, ':', full);
        }
      }

      await new Promise((resolve, reject) => {
        db.run('DELETE FROM photos WHERE session_id = ?', [currentSessionId], (err) => {
          if (err) reject(err); else resolve();
        });
      });
    }

    await Promise.all(files.map((file, index) => insertPhoto(file, index)));

    // Respond with JSON telling the client where to redirect so client-side can navigate
    res.json({ redirect: `/adjust-sas?sessionId=${currentSessionId}` });
  } catch (err) {
    console.error("DB Error:", err);
    res.status(500).send("Database error");
  }
});

// Save adjusted photos
app.post("/saveAdjustments-sas", upload.array("adjustedPhotos", 3), (req, res) => {
  const { sessionId } = req.body;
  const files = req.files.map(f => "/uploads/" + f.filename);
  console.log('saveAdjustments: uploaded adjusted files =', req.files.map(f => f.filename));

  // Update photos with adjusted versions
  const updatePhoto = (file, index) => {
    return new Promise((resolve, reject) => {
      db.run(
        "UPDATE photos SET adjusted_path = ? WHERE session_id = ? AND order_in_session = ?",
        [file, sessionId, index + 1],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  };

  Promise.all(files.map((file, index) => updatePhoto(file, index)))
    .then(() => {
      // Update session status to completed
      return new Promise((resolve, reject) => {
        db.run(
          "UPDATE photo_sessions SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?",
          [sessionId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    })
    .then(() => {
      // Tell client to navigate to printing with the sessionId so printing can forward to /save
      res.json({ redirect: `/printing?sessionId=${sessionId}` });
    })
    .catch(err => {
      console.error("Error saving adjustments:", err);
      res.status(500).send("Error saving adjustments");
    });
});


// Save adjusted photos
app.post("/saveAdjustments-classroom", upload.array("adjustedPhotos", 3), (req, res) => {
  const { sessionId } = req.body;
  const files = req.files.map(f => "/uploads/" + f.filename);
  console.log('saveAdjustments: uploaded adjusted files =', req.files.map(f => f.filename));

  // Update photos with adjusted versions
  const updatePhoto = (file, index) => {
    return new Promise((resolve, reject) => {
      db.run(
        "UPDATE photos SET adjusted_path = ? WHERE session_id = ? AND order_in_session = ?",
        [file, sessionId, index + 1],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  };

  Promise.all(files.map((file, index) => updatePhoto(file, index)))
    .then(() => {
      // Update session status to completed
      return new Promise((resolve, reject) => {
        db.run(
          "UPDATE photo_sessions SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?",
          [sessionId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    })
    .then(() => {
      // Tell client to navigate to printing with the sessionId so printing can forward to /save
      res.json({ redirect: `/printing?sessionId=${sessionId}` });
    })
    .catch(err => {
      console.error("Error saving adjustments:", err);
      res.status(500).send("Error saving adjustments");
    });
});

// Printing transition after done adjusting
app.post("/printing", (req, res) => {
  const { photos, location } = req.body;
  res.render("printing", { photos, location });
});

// Done → Save page
app.get("/done", (req, res) => {
  const { photos, location } = req.query;
  res.render("save", { photos, location });
});

// Server start
app.listen(PORT, () => {
  console.log("✅ SnapQuest running at http://localhost:3000");
});


