const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./database/snapquest.db');

const adds = [
  "ALTER TABLE photos ADD COLUMN session_id INTEGER",
  "ALTER TABLE photos ADD COLUMN photo_path TEXT",
  "ALTER TABLE photos ADD COLUMN adjusted_path TEXT",
  "ALTER TABLE photos ADD COLUMN order_in_session INTEGER"
];

function runAdd(i){
  if(i>=adds.length){
    console.log('Migration finished. Current photos table schema:');
    db.all('PRAGMA table_info(photos)', (err, rows) => {
      if(err) console.error('PRAGMA ERR', err);
      else console.log(rows);
      db.close();
    });
    return;
  }
  db.run(adds[i], (err) => {
    if(err) console.error('SKIP/ERR', adds[i], err.message);
    else console.log('OK', adds[i]);
    runAdd(i+1);
  });
}

runAdd(0);
