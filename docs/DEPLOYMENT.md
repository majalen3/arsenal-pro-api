# Deployment truth and survival checklist

- Merged != deployed. Check `GET /api/health`: `version`, `build`, `db`, `ready`.
- Free Postgres can expire. Before expiry: export/backup, test restore, set calendar alarm 7 days prior. Do not move hosting or spend without owner approval.
- After deploy: health check, account login smoke, sync smoke, feedback submit smoke.
- Backup code/device code is full access to that data; accounts are preferred.
