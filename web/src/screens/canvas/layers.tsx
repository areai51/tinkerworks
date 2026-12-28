import { useEffect, useState } from "react";
import { ViewportPortal } from "@xyflow/react";
import type { Presence } from "../../../../src/contracts.ts";
import { onPresence } from "../../live.ts";
import { getMe } from "../../me.ts";
import { colorFor } from "./sketch.ts";

/** Other people's cursors on the canvas, in flow coordinates. Never intercepts pointer events. */
export function CanvasLayers(_props: { mode: "live" | "edit" }) {
	const [all, setAll] = useState<Presence[]>([]);
	useEffect(() => {
		const stop = onPresence(setAll);
		return () => {
			stop();
		};
	}, []);
	const me = getMe();
	const others = all.filter((entry) => entry.view === "canvas" && entry.by.id !== me?.id && entry.cursor !== undefined);
	return (
		<ViewportPortal>
			<div className="peer-layer" aria-hidden="true">
				{others.map((entry) => {
					const point = entry.cursor!;
					return (
						<div
							key={entry.client}
							className={`peer-cursor peer-${colorFor(entry.by.id)}`}
							style={{ transform: `translate(${point.x}px, ${point.y}px)` }}
						>
							<span className="peer-dot" />
							<span className="peer-name">{entry.by.name}</span>
						</div>
					);
				})}
			</div>
		</ViewportPortal>
	);
}
