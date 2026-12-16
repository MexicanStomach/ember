// Prints an electron-builder config for the personal, ad-hoc signed Mac build.
// Same as package.json "build", minus Ember Drive (needs Developer ID + FSKit profile),
// notarization and publishing, and signed with the ad-hoc identity "-".
const pkg = require("../package.json")

const config = JSON.parse(JSON.stringify(pkg.build))
config.publish = null
config.mac = {
  ...config.mac,
  identity: "-",
  hardenedRuntime: false,
  notarize: false,
  extraResources: (config.mac.extraResources || []).filter((entry) => !String(entry.from).startsWith("native/drive/")),
}
delete config.afterSign

process.stdout.write(JSON.stringify(config, null, 2))
