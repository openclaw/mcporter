import packageMetadata from '../package.json' with { type: 'json' };

// A static import also embeds the generating version in standalone bundles.
export const MCPORTER_VERSION = packageMetadata.version;
export const MCPORTER_GENERATOR = { name: packageMetadata.name, version: MCPORTER_VERSION };
