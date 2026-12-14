# Household Finance

A private, offline finance tracker for the household: checking & savings, cash, 401(k)s, stocks, loans,
monthly income and bills (with a month-by-month budget), goals and a debt payoff planner.

**No data is in this repository.** Every number you enter is encrypted with your PIN
(AES-256-GCM, key from PBKDF2) and stored only in your phone's browser storage. The app never sends data anywhere.

## Install on Android (Pixel)
1. Open the GitHub Pages URL in **Chrome**.
2. Menu (⋮) → **Install app** (or *Add to Home screen* → *Install*).
3. Open it from the home screen icon. It runs full-screen and works offline.

## Backups
Settings → **Save backup file** creates an encrypted `.json` file. Keep it in Google Drive.
To restore it on a new phone, you need the PIN that was active when the backup was made.
Clearing Chrome's site data or uninstalling the app erases the on-phone copy, so back up regularly.

## Development
No build step. Serve the folder (`python3 -m http.server`) and open it. Run the finance math tests with `npm test`.
When you change files, bump `VERSION` in `sw.js` so installed copies pick up the update.
