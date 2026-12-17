// Prints an electron-builder config for the personal, ad-hoc signed Mac build.
// Same as package.json "build", minus Ember Drive (needs Developer ID + FSKit profile),
// notarization and publishing, and left unsigned for CI to ad-hoc sign.
const pkg = require("../package.json")

const config = JSON.parse(JSON.stringify(pkg.build))
config.publish = null
config.mac = {
  ...config.mac,
  // CI ad-hoc signs the finished bundle itself, then makes the zip and DMG.
  identity: null,
  target: [{ target: "dir", arch: ["arm64"] }],
  hardenedRuntime: false,
  notarize: false,
  extraResources: (config.mac.extraResources || []).filter((entry) => !String(entry.from).startsWith("native/drive/")),
}
delete config.afterSign

process.stdout.write(JSON.stringify(config, null, 2))
