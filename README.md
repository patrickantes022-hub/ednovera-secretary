# Ednovera Attendance

This phone app lets a class secretary save attendance offline and send it to the teacher as an encrypted attendance file wrapped in a shareable `.txt` file.

## Build

Use Node.js 22.12 or later and the pinned npm lockfile.

```sh
npm ci
npm run build
```

Deploy the contents of `dist/` to a static HTTPS host. The default base is `/`. To build for a subdirectory, set `VITE_BASE` to the full path, including the leading and trailing slashes.

```powershell
$env:VITE_BASE = '/ednovera-secretary/'
npm run build
```

```sh
VITE_BASE=/ednovera-secretary/ npm run build
```

Use `npm run preview` to try the production build at its configured base path on localhost. In Chrome, load the app once while connected and wait for “Ready to use offline.” The browser can add it to the home screen. The camera uses HTTPS or localhost. Keep the same browser, origin and base path to retain saved data. Clearing the site’s data removes the class and marks.

## Checks

```sh
npm test
npx playwright install chromium
npm run test:browser
```

The browser test builds and serves the app at `/h2/`. Set `PLAYWRIGHT_CHANNEL=msedge` to use an installed Edge browser, or set `H2_SCREENSHOTS` to a folder to save screenshots. The camera stream and share sheet are simulated with fictional data.

## Phone data

The app saves the class, link key, marks and salted PIN hash in IndexedDB. The service worker caches the static app files. The PIN gates teacher actions in the app. Anyone with access to the phone’s browser storage can access that local data, so use the phone’s screen lock. The attendance file includes learner codes only and its marks are encrypted. Teachers review and approve imported files in Ednovera.

## Test scores (Form 14)

When the adviser turns on "Secretary can enter test scores" in Ednovera, the secretary can also type the raw scores of a term exam or summative test. **Class options → Scan test QR** (or Scan setup QR) reads the test QR (`EDNSCR1…`), which must belong to the same class link. **Test scores** lists the tests; a test lists its subjects; a subject shows the total items (locked when the teacher set them) and one big numeric field per learner who was on the roster on the test's date. Scores save as they are typed, a score above the items is refused, and an empty field is never 0. **Send scores to teacher** makes one `scores-<title>-<date>.txt` file per test in the same encrypted envelope as attendance. The exact formats are in `format/FORMAT.md` section 9. Removing a test from the phone needs the teacher PIN.

## What's new (1.4.1)

See your app version and check for updates on Home.

## Attendance details (1.4.0)

On a day, tap a name: Present, Absent, Late or Left class (cutting). Late and Left class take an optional time (an arrival time starts at the phone's clock only for today). Absent takes an optional "Excuse letter brought" tick and a reason chosen from a fixed list. There is no free text. Details go to the teacher only when the class code says their Ednovera reads them; otherwise the phone lists what would be left out before sending the basic file. Confirming receipt removes times, reasons and ticks from the phone. See `format/FORMAT.md` section 11.

The saved data format is 3, so a tab still running 1.3.1 cannot write over it. Updates go forward only.
