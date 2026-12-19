// A module-resolution hook that lets node load a build's generated TypeScript bindings as they
// are: an import with no extension, made from a `.ts` file, is first tried as `<name>.ts`.
const EXTENSION = /\.[cm]?[jt]s$/;

/** Node's `resolve` hook: the `.ts` file first for an extensionless relative import of a `.ts`. */
export async function resolve(specifier, context, next) {
  const relative = specifier.startsWith('./') || specifier.startsWith('../');
  if (relative && !EXTENSION.test(specifier) && context.parentURL?.endsWith('.ts')) {
    try {
      return await next(`${specifier}.ts`, context);
    } catch {
      // No `.ts` file by that name: resolve the import as written.
    }
  }
  return next(specifier, context);
}
