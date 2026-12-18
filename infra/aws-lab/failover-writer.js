// Failover test writer for mongosh. Writes numbered documents every 100 ms with w: "majority" and
// prints a number only AFTER the database confirmed it. Run it from your computer:
//
//   mongosh "<the address you stored>" --tlsCAFile ./<db>-ca.pem --quiet failover-writer.js | tee writes.log
//
// Stop it with Ctrl+C. Then check every confirmed number exists (README of this folder, step T5).
// Use a throwaway database: it writes to lab_failover.writes.
const coll = db.getSiblingDB('lab_failover').writes;
let n = coll.find().sort({ n: -1 }).limit(1).toArray()[0]?.n ?? 0;
let lastOk = Date.now();
let down = false;
for (;;) {
  n += 1;
  try {
    coll.insertOne({ n, at: new Date() }, { writeConcern: { w: 'majority', wtimeout: 5000 } });
    const now = Date.now();
    if (down) print(`RESUMED after ${((now - lastOk) / 1000).toFixed(1)} s without a confirmed write`);
    print(`OK ${n} ${new Date(now).toISOString()}`);
    lastOk = now;
    down = false;
  } catch (error) {
    // Not confirmed: this number may or may not exist afterwards, and both are fine.
    print(`FAILED ${n} ${new Date().toISOString()} ${error.codeName ?? error.message}`);
    down = true;
  }
  sleep(100);
}
