// Prices are in cents. The rest of the codebase formats them for display.
export function total(items) {
	return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
