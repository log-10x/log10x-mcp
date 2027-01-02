/**
 * Quote a value for POSIX shell single-quoting.
 *
 * Every tool argument that reaches a rendered script goes through here. A
 * scope of `'; curl evil.example` is then a log-group name that matches
 * nothing, which is the correct outcome: the emitted script is text the user
 * reads before running, and a value that could rewrite the script's structure
 * would defeat the reading.
 */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A value for a command line: as it is when it is plain or a `<placeholder>`, quoted otherwise. */
export function shArg(value: string): string {
  return /^([A-Za-z0-9_][A-Za-z0-9_.:\/@-]*|<[a-z-]+>)$/.test(value) ? value : shQuote(value);
}

/** A name for a command line, or the placeholder when the value is missing or is not a plain name. */
export function shName(value: string | null | undefined, placeholder: string): string {
  return value && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ? value : placeholder;
}
