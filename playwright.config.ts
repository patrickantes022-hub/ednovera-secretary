import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/browser",
  timeout: 60_000,
  use: {
    baseURL: "http://localhost:4182/h2/",
    viewport: { width: 360, height: 740 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    locale: "en-PH",
    timezoneId: "Asia/Manila",
    channel: process.env.PLAYWRIGHT_CHANNEL,
  },
  webServer: {
    command: "npm run build && npm run preview -- --host localhost --port 4182 --strictPort",
    url: "http://localhost:4182/h2/",
    env: { VITE_BASE: "/h2/" },
  },
});
