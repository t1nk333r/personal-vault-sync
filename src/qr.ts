import qrcode from "qrcode-generator";

/** QR modules for an ASCII string (setup links are base64url), true = dark. */
export function qrMatrix(text: string): boolean[][] {
	const qr = qrcode(0, "M");
	qr.addData(text, "Byte");
	qr.make();
	const n = qr.getModuleCount();
	return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => qr.isDark(r, c)));
}

/** Draw onto a canvas with a white quiet zone, so it scans even from a dark-themed screen. */
export function drawQr(canvas: HTMLCanvasElement, text: string, sizePx = 320, margin = 4): void {
	const matrix = qrMatrix(text);
	const modules = matrix.length + margin * 2;
	const scale = Math.max(2, Math.floor(sizePx / modules));
	canvas.width = canvas.height = modules * scale;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas is not available");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = "#000000";
	matrix.forEach((row, r) =>
		row.forEach((dark, c) => {
			if (dark) ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
		}),
	);
}
