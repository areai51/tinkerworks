#!/bin/sh
# Fails when a file holds something that looks like a real credential. Prints where, never the value.
# Build output is scanned too, unless git ignores it: it gets published.
scan() {
	find . \( -name .git -o -name node_modules -o -name vendor -o -name .venv -o -name target \) -prune -o \
		-type f -exec grep -naoH "$@" {} +
}

# Formats issued by providers: a match is almost certainly a live key.
keys='AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60}|sk-ant-[A-Za-z0-9_-]{24}|sk-(proj-)?[A-Za-z0-9_-]{40}'
keys="$keys|sk_live_[A-Za-z0-9]{20}|xox[abprs]-[0-9]{8,}-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN ([A-Z]+ )?PRIVATE KEY-----"

# A quoted literal assigned to a credential-sounding name, unless the value itself is an obvious placeholder.
assigned="(password|passwd|secret|api_?key|access_?token|auth_?token)[\"']?[[:space:]]*[:=][[:space:]]*[\"'][^\"' \$<>{}]{12,}[\"']"

found=$(
	{
		scan -E -e "$keys"
		scan -iE -e "$assigned" | grep -viE "[\"'][^\"']*(example|placeholder|changeme|dummy|xxxx|\*\*\*\*)[^\"']*[\"']\$"
	} | LC_ALL=C cut -d: -f1,2 | sort -u | while IFS= read -r place; do
		git check-ignore -q -- "${place%:*}" 2>/dev/null || printf '%s\n' "$place"
	done
)

[ -z "$found" ] && exit 0
echo "Possible secrets (file:line). Read them from the environment instead:"
printf '%s\n' "$found" | head -n 20
exit 1
