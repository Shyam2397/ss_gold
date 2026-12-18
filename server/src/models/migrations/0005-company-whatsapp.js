// v5 company WhatsApp number: nullable whatsapp_number on company_details
// (Settings > Company). Digits-only Indian mobile; shown as the contact in
// shared Skin Testing WhatsApp reports. Safe to re-run (IF NOT EXISTS).
async function up(client) {
  await client.query(
    'ALTER TABLE company_details ADD COLUMN IF NOT EXISTS whatsapp_number VARCHAR(20)'
  );
}

module.exports = { version: 5, name: 'company-whatsapp-number', up };
