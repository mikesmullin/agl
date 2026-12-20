try {
  // support optional coffeescript dependencies
  await import('/workspace/agl-common/node_modules/bun-coffeescript/register');
} catch {
}
