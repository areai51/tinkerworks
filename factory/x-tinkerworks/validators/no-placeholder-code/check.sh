#!/bin/sh
# Fails when a source file holds a stand-in for code that was never written.
pattern='(//|#|/\*)[[:space:]]*(\.\.\.|…)?[[:space:]]*(rest of (the |your )?(code|file|implementation)|(existing|remaining) (code|implementation)( (here|goes here|unchanged|remains))?[[:space:]]*(\.\.\.|…))'
pattern="$pattern|(TODO|FIXME):?[[:space:]]*implement|your (code|implementation|logic) (goes )?here|implementation goes here"
pattern="$pattern|(Error|Exception|panic|todo!|unimplemented!)[[:space:]]*\\([[:space:]]*[\"'\`]not (yet )?implemented"

found=$(find . \( -name .git -o -name node_modules -o -name vendor -o -name dist -o -name build -o -name .venv -o -name target \) -prune -o \
	-type f \( -name '*.js' -o -name '*.jsx' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.ts' -o -name '*.tsx' -o -name '*.py' -o -name '*.rb' \
	-o -name '*.go' -o -name '*.rs' -o -name '*.java' -o -name '*.kt' -o -name '*.swift' -o -name '*.php' -o -name '*.cs' -o -name '*.c' \
	-o -name '*.h' -o -name '*.cpp' -o -name '*.sh' -o -name '*.sql' \) \
	-exec grep -niE -e "$pattern" /dev/null {} +)

[ -z "$found" ] && exit 0
echo "Placeholder code found. Write the real implementation:"
printf '%s\n' "$found" | head -n 20
exit 1
