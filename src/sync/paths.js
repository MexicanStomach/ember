// Path checks for the sync folder, which can be a whole drive (G:\) as well as a folder.

const path = require("node:path");

/**
 * True when `child` is somewhere below `parent` (not `parent` itself). Uses path.relative, so
 * roots like "G:\\" or "/" work, and compares case-insensitively on Windows and macOS.
 */
function isInside(child, parent, { pathImpl = path, platform = process.platform } = {}) {
  if (!child || !parent) return false;
  let from = pathImpl.resolve(parent);
  let to = pathImpl.resolve(child);
  if (platform === "win32" || platform === "darwin") {
    from = from.toLowerCase();
    to = to.toLowerCase();
  }
  const relative = pathImpl.relative(from, to);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(relative);
}

module.exports = { isInside };
