// One row per published package, keyed by the component of its tag: its published name, where it lives, the registry
// that takes it and the file that holds its version; for npm also its module format and licence. A tag of any other
// component publishes nothing. Core comes before the package that depends on it.
const npm = (directory, name, format = "module", license = "Apache-2.0") => ({
  directory,
  name,
  format,
  license,
  registry: "npm",
  version: "package.json",
});

export const PUBLISHED = {
  core: npm("packages/core", "@shoutory/core"),
  "provider-sdk": npm("packages/provider-sdk", "@shoutory/provider-sdk"),
  cli: npm("packages/cli", "@shoutory/cli"),
  "sdk-node": npm("packages/sdk-node", "@shoutory/sdk-node"),
  n8n: npm("integrations/n8n", "n8n-nodes-shoutory", "commonjs", "MIT"),
  "sdk-python": {
    directory: "packages/sdk-python",
    name: "shoutory",
    registry: "pypi",
    version: "pyproject.toml",
  },
};
