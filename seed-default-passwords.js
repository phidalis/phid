// seed-default-passwords.js
// Sets every migrated user's password to "1234" by writing directly into the
// `credentials` table with the service_role key (bypasses RLS on purpose —
// this table is locked down from the browser/anon key by design).
//
// Run AFTER you've restored pesa-backup-converted.json via the admin panel,
// or independently — it only needs the backup JSON for each user's id+email.
//
// Usage:
//   npm install @supabase/supabase-js
//   node seed-default-passwords.js

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const fs = require('fs');

const SUPABASE_URL = 'https://oomcbuiugvgdszdrlbbj.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = 'PASTE_YOUR_SERVICE_ROLE_KEY_HERE'; // never ship this anywhere public

const DEFAULT_PASSWORD = '1234';
const BACKUP_FILE = 'pesa-backup-converted.json'; // the file I generated, in this same folder

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Must match supabase-compat.js's hashPassword() exactly:
//   sha256$<salt>$<hex(sha256(`${salt}:${password}`))>
function hashPassword(password, salt) {
  const hex = crypto.createHash('sha256').update(`${salt}:${password}`, 'utf8').digest('hex');
  return `sha256$${salt}$${hex}`;
}

async function upsertBatch(rows) {
  const errors = [];
  for (let i = 0; i < rows.length; i += 400) {
    const { error } = await supabase.from('credentials').upsert(rows.slice(i, i + 400), { onConflict: 'id' });
    if (error) errors.push(`batch ${i / 400 + 1}: ${error.message}`);
  }
  return errors;
}

(async () => {
  const backup = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
  const userRows = backup.data.users || [];
  console.log(`Found ${userRows.length} users in the backup.`);

  const rows = [];
  let skipped = 0;
  for (const row of userRows) {
    const email = row.data && row.data.email;
    if (!email) { skipped++; continue; }
    const salt = crypto.randomUUID().slice(0, 12);
    rows.push({
      id: row.id,                               // same uid as their users row — keeps balance/profile linked
      email,
      password_hash: hashPassword(DEFAULT_PASSWORD, salt),
      created_at: new Date().toISOString(),
    });
  }

  console.log(`Prepared ${rows.length} credentials rows (skipped ${skipped} with no email).`);
  const errors = await upsertBatch(rows);
  if (errors.length) {
    console.log('Done with errors:');
    errors.forEach(e => console.log(' -', e));
  } else {
    console.log(`Done. Every migrated user can now log in with password "${DEFAULT_PASSWORD}" and their email.`);
  }
})();
