const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./database/snapquest.db');

defaultTemplates.forEach(template => {
  db.run(
    'INSERT OR IGNORE INTO templates (name, photo_count, layout_config) VALUES (?, ?, ?)',
    [template.name, template.photo_count, template.layout_config],
    err => {
      if (err) {
        console.error('Error inserting template:', err);
      } else {
        console.log('Template inserted:', template.name);
      }
    }
  );
});

// Close database after initialization
setTimeout(() => {
  db.close();
  console.log('Database initialization completed');
}, 1000);