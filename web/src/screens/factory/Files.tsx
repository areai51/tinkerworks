import { useState } from "react";
import { plural } from "../../format.ts";
import { can } from "../../me.ts";
import { href, navigate } from "../../router.ts";
import { Disclosure, Empty, Icon } from "../../ui.tsx";

export function Files({ files }: { files: string[] }) {
	const [filter, setFilter] = useState("");
	const shown = files.filter((f) => f.toLowerCase().includes(filter.toLowerCase()));
	return (
		<>
			<div className="filter">
				<label htmlFor="filter">Filter files</label>
				<input id="filter" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} />
				{can("collaborator") && (
					<button type="button" className="button primary" onClick={() => navigate("#/factory/new")}>
						<Icon name="plus" />
						New file
					</button>
				)}
			</div>
			{shown.length ? <FileList files={shown} /> : <Empty>{files.length ? "No file matches." : "No files."}</Empty>}
		</>
	);
}

function FileList({ files }: { files: string[] }) {
	return (
		<ul className="list">
			{files.map((file) => (
				<li key={file}>
					<a className="row file" href={href.file(file)}>
						{file}
					</a>
				</li>
			))}
		</ul>
	);
}

/** The files that define a component: those with a path segment named after it. */
export function Sources({ files, name }: { files: string[]; name: string }) {
	const mine = files.filter((f) => f.split("/").some((part) => part === name || part.replace(/\.[^.]+$/, "") === name));
	if (!mine.length) return null;
	return (
		<Disclosure summary={<span>{plural(mine.length, "file")}</span>}>
			<FileList files={mine} />
		</Disclosure>
	);
}
