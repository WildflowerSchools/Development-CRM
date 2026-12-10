import { build, context } from "esbuild";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";

const watch = process.argv.includes("--watch");
const outdir = "build/chrome-mv3";
const common = {
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome109",
  sourcemap: false,
  logLevel: "info",
  define: {
    "process.env.PLASMO_PUBLIC_API_URL": JSON.stringify(process.env.PLASMO_PUBLIC_API_URL ?? ""),
  },
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await cp("assets/icon.png", `${outdir}/icon.png`);

const manifest = {
  manifest_version: 3,
  name: "Wildflower Foundation CRM",
  version: "1.0.2",
  description: "Tracks email opens for Gmail messages and links them to contacts in the Wildflower Fundraising CRM.",
  permissions: ["storage"],
  host_permissions: [
    "https://*.replit.app/*",
    "https://*.replit.dev/*",
    "https://mail.google.com/*",
  ],
  action: {
    default_title: "Wildflower Tracking",
    default_popup: "popup.html",
    default_icon: "icon.png",
  },
  icons: { 16: "icon.png", 32: "icon.png", 48: "icon.png", 128: "icon.png" },
  content_scripts: [{
    matches: ["https://mail.google.com/*"],
    js: ["content.js"],
    run_at: "document_idle",
  }],
};
await writeFile(`${outdir}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(`${outdir}/popup.html`, "<!doctype html><html><body><div id=\"root\"></div><script src=\"popup.js\"></script></body></html>\n");

const options = [
  { ...common, entryPoints: ["content.ts"], outfile: `${outdir}/content.js` },
  { ...common, entryPoints: ["popup.tsx"], outfile: `${outdir}/popup.js` },
];

if (watch) {
  const contexts = await Promise.all(options.map((option) => context(option)));
  await Promise.all(contexts.map((item) => item.watch()));
  console.log(`Watching ${outdir}`);
} else {
  await Promise.all(options.map((option) => build(option)));
}
