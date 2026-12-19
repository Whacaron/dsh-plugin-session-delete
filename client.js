window.__ModuleLoader__.load({
	id: "dsh-plugin-session-delete",
	factory(require) {
		const React = require("react");
		const h = React.createElement;
		const DELETE_ROUTE = "/dsh-session-delete/delete";
		const ICON_KEY = "session-delete.trash";
		const HOLD_MS = 2000;

		/** Stop the active hold animation without touching React state. */
		function stopHoldAnimation(hold) {
			if (hold.raf !== 0) {
				cancelAnimationFrame(hold.raf);
				hold.raf = 0;
			}
			hold.active = false;
		}

		/** Non-linear progress: gentle start, quick middle, soft landing at 100%. */
		function easeInOutCubic(t) {
			return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
		}

		const DICTIONARIES = {
			zh: {
				"menu.delete": "删除会话",
				"menu.running": "删除会话（运行中）",
				"dialog.title": "永久删除会话？",
				"dialog.body": "“{title}”的完整历史记录、投影缓存与工作区登记将被永久删除，无法撤销。归档可以隐藏会话但保留这些数据。",
				"dialog.children": "如果它有子智能体会话，那些会话也会一并删除。",
				"dialog.cancel": "取消",
				"dialog.hold": "长按删除",
				"dialog.holding": "继续按住…",
				"dialog.progressLabel": "长按删除进度",
				"dialog.busy": "正在删除…",
				"dialog.close": "关闭",
				"toast.deleted": "会话已删除",
				"error.busy": "这个会话仍被本次运行的 DeepSeek Harness 占用（处于打开或已加载状态），无法安全删除。可以删除其他历史会话，或在重启 DeepSeek Harness 后、尚未打开这个会话时再试。",
				"error.notFound": "会话已不存在，可能已被删除。",
				"error.unsupported": "这个会话的存储格式不支持删除，未做任何修改。",
				"error.artifactMissing": "找不到这个会话的存储文件，未做任何修改。",
				"error.invalid": "请求无效，未做任何修改。",
				"error.unauthorized": "没有权限执行删除。",
				"error.network": "无法连接到 DeepSeek Harness，请稍后重试。",
				"error.failed": "删除失败，请稍后重试。"
			},
			en: {
				"menu.delete": "Delete session",
				"menu.running": "Delete session (running)",
				"dialog.title": "Permanently delete this session?",
				"dialog.body": "The complete history, projection cache and workspace records of “{title}” will be permanently deleted. This cannot be undone. Archive hides a session but keeps that data.",
				"dialog.children": "Any subagent sessions it owns are deleted as well.",
				"dialog.cancel": "Cancel",
				"dialog.hold": "Hold to delete",
				"dialog.holding": "Keep holding…",
				"dialog.progressLabel": "Hold-to-delete progress",
				"dialog.busy": "Deleting…",
				"dialog.close": "Close",
				"toast.deleted": "Session deleted",
				"error.busy": "This session is still held by the running DeepSeek Harness process (open or loaded), so it cannot be deleted safely. Delete another historical session, or restart DeepSeek Harness and try again before opening this session.",
				"error.notFound": "This session no longer exists. It may already have been deleted.",
				"error.unsupported": "This session's storage format cannot be deleted. Nothing was changed.",
				"error.artifactMissing": "The session's stored files could not be found. Nothing was changed.",
				"error.invalid": "The request was invalid. Nothing was changed.",
				"error.unauthorized": "You do not have permission to delete this session.",
				"error.network": "Could not reach DeepSeek Harness. Try again shortly.",
				"error.failed": "Deletion failed. Try again shortly."
			}
		};

		/** A tiny external store for the one pending confirmation (works without any client package). */
		function createStore() {
			let state = { request: null };
			const listeners = new Set();
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			return {
				getSnapshot: () => state,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				open(sessionId, displayTitle) {
					state = { request: { sessionId, displayTitle } };
					emit();
				},
				close() {
					state = { request: null };
					emit();
				}
			};
		}

		function TrashIcon() {
			return h("svg", {
				width: 14, height: 14, viewBox: "0 0 16 16", fill: "none",
				stroke: "currentColor", strokeWidth: 1.35, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true
			},
				h("path", { d: "M2.5 4.25h11" }),
				h("path", { d: "M6 4.25V2.9c0-.36.29-.65.65-.65h2.7c.36 0 .65.29.65.65v1.35" }),
				h("path", { d: "M4 4.25l.55 8.3c.04.63.56 1.1 1.19 1.1h4.52c.63 0 1.15-.47 1.19-1.1L12 4.25" }),
				h("path", { d: "M6.6 6.75v4.25M9.4 6.75v4.25" })
			);
		}

		function CloseIcon() {
			return h("svg", { width: 13, height: 13, viewBox: "0 0 14 14", fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", "aria-hidden": true },
				h("path", { d: "M2.5 2.5l9 9M11.5 2.5l-9 9" }));
		}

		const CSS = [
			".dsh-sdel-root{pointer-events:auto;position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:24px}",
			".dsh-sdel-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.35));backdrop-filter:var(--dsw-mask-blur,blur(2px))}",
			".dsh-sdel-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:18px;width:min(440px,100%);max-height:100%;overflow:auto;padding:22px 24px 20px;border-radius:var(--dsw-radius-panel,12px);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.25));outline:none}",
			".dsh-sdel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}",
			".dsh-sdel-title{margin:0;font-size:16px;line-height:24px;font-weight:500}",
			".dsh-sdel-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin:-3px -5px 0 0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary,#666);cursor:pointer}",
			".dsh-sdel-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}",
			".dsh-sdel-close:focus-visible,.dsh-sdel-dialog button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#1668dc));outline-offset:2px}",
			".dsh-sdel-text{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,#111)}",
			".dsh-sdel-note{margin:0;font-size:12px;line-height:19px;color:var(--dsw-alias-label-tertiary,#777)}",
			".dsh-sdel-error{margin:0;padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary,#c0392b);background:var(--dsw-alias-bg-error-1,rgba(192,57,43,.08))}",
			".dsh-sdel-foot{display:flex;justify-content:flex-end;gap:8px}",
			".dsh-sdel-btn{display:inline-flex;align-items:center;justify-content:center;min-width:72px;height:32px;padding:0 14px;border-radius:var(--dsw-radius-md,8px);font-size:13px;line-height:20px;cursor:pointer;border:1px solid var(--dsw-alias-border-l3,#ccc);background:transparent;color:var(--dsw-alias-label-primary,#111)}",
			".dsh-sdel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}",
			".dsh-sdel-btn:disabled{cursor:default;opacity:.5}",
			".dsh-sdel-danger{position:relative;overflow:hidden;min-width:128px;border-color:transparent;background:var(--dsw-alias-state-error-primary,#c0392b);color:#fff;user-select:none;touch-action:manipulation}",
			".dsh-sdel-danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary,#c0392b);filter:brightness(.93)}",
			".dsh-sdel-danger.dsh-sdel-holding:hover{filter:none}",
			".dsh-sdel-progress{position:absolute;top:0;bottom:0;left:0;display:block;background:rgba(255,255,255,.32);pointer-events:none;transition:none}",
			".dsh-sdel-label{position:relative;z-index:1;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;pointer-events:none}"
		].join("");
		const CSS_TAG_ID = "dsh-plugin-session-delete/dialog.css";

		/** Insert the dialog stylesheet and return the disposer that removes it on plugin unload. */
		function insertStyle() {
			if (typeof document === "undefined") return () => {};
			const tag = document.createElement("style");
			tag.dataset.dshSdel = CSS_TAG_ID;
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return () => tag.remove();
		}

		function errorText(t, body) {
			const code = body !== null && typeof body === "object" ? body.code : undefined;
			switch (code) {
				case "busy": return t("error.busy");
				case "not-found": return t("error.notFound");
				case "unsupported-storage": return t("error.unsupported");
				case "artifact-missing": return t("error.artifactMissing");
				case "invalid-id": return t("error.invalid");
				default: return t("error.failed");
			}
		}

		/**
		 * Install the context-menu contribution and the confirmation overlay.
		 * @param ctx - Client plugin context.
		 */
		function apply(ctx) {
			const t = ctx.locale.bind("sessionDelete");
			ctx.effect(() => insertStyle(), "session-delete: style");
			ctx.effect(() => ctx.locale.register("sessionDelete", DICTIONARIES), "session-delete: locale");
			const store = createStore();

			ctx.effect(() => ctx.contextMenus.register({
				id: "dsh-plugin-session-delete.delete",
				target: "session",
				order: 700,
				observe: () => [ctx.sessions.list],
				resolve(target) {
					const row = ctx.sessions.list.getSnapshot().byId[target.sessionId];
					const action = {
						id: "delete",
						label: row !== undefined && row.running === true ? t("menu.running") : t("menu.delete"),
						icon: { key: ICON_KEY },
						danger: true,
						separatorBefore: true,
						afterContent: true,
						disabled: row !== undefined && row.running === true,
					};
					if (action.disabled) return [action];
					action.failureLabel = t("error.failed");
					action.run = () => {
						store.open(target.sessionId, target.displayTitle);
					};
					return [action];
				}
			}), "session-delete: context menu");

			ctx.slots.inject("contextMenu.icon", () => ctx.slots.register({
				name: "contextMenu.icon", key: ICON_KEY
			}, TrashIcon));

			function SessionDeleteDialog() {
				const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
				const request = state.request;
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const [holding, setHolding] = React.useState(false);
				const [progress, setProgress] = React.useState(0);
				const dialogRef = React.useRef(null);
				const cancelRef = React.useRef(null);
				const previousFocus = React.useRef(null);
				const holdRef = React.useRef({ raf: 0, start: 0, active: false });
				const confirmRef = React.useRef(() => {});
				const sessionId = request === null ? null : request.sessionId;

				React.useEffect(() => {
					if (sessionId === null) return undefined;
					stopHoldAnimation(holdRef.current);
					setBusy(false);
					setError(null);
					setHolding(false);
					setProgress(0);
					previousFocus.current = document.activeElement;
					const frame = requestAnimationFrame(() => cancelRef.current?.focus());
					return () => {
						cancelAnimationFrame(frame);
						stopHoldAnimation(holdRef.current);
						const previous = previousFocus.current;
						if (previous !== null && typeof previous.focus === "function" && document.contains(previous)) previous.focus();
					};
				}, [sessionId]);

				React.useEffect(() => {
					if (sessionId === null) return undefined;
					const onKeyDown = (event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if (!busy) {
								stopHoldAnimation(holdRef.current);
								setHolding(false);
								setProgress(0);
								store.close();
							}
							return;
						}
						if (event.key !== "Tab") return;
						const dialog = dialogRef.current;
						if (dialog === null) return;
						const focusable = [...dialog.querySelectorAll("button:not([disabled]), [tabindex]:not([tabindex='-1'])")];
						if (focusable.length === 0) return;
						const first = focusable[0];
						const last = focusable[focusable.length - 1];
						if (event.shiftKey && document.activeElement === first) {
							event.preventDefault();
							last.focus();
						} else if (!event.shiftKey && document.activeElement === last) {
							event.preventDefault();
							first.focus();
						}
					};
					const onWindowBlur = () => {
						if (!holdRef.current.active) return;
						stopHoldAnimation(holdRef.current);
						setHolding(false);
						setProgress(0);
					};
					window.addEventListener("keydown", onKeyDown, true);
					window.addEventListener("blur", onWindowBlur);
					return () => {
						window.removeEventListener("keydown", onKeyDown, true);
						window.removeEventListener("blur", onWindowBlur);
					};
				}, [sessionId, busy]);

				if (request === null) return null;

				const confirm = async () => {
					if (busy) return;
					setBusy(true);
					setError(null);
					try {
						const response = await fetch(DELETE_ROUTE, {
							method: "POST",
							credentials: "same-origin",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ sessionId: request.sessionId })
						});
						const body = await response.json().catch(() => null);
						if (response.status === 401 || response.status === 403) {
							setError(t("error.unauthorized"));
							return;
						}
						if (!response.ok || body === null || body.ok !== true) {
							setError(errorText(t, body));
							return;
						}
						store.close();
						try {
							await ctx.sessions.refresh();
						} catch {
							// The Host also pushes the Session list control baseline.
						}
						ctx.contextMenus.notify(t("toast.deleted"), true);
					} catch {
						setError(t("error.network"));
					} finally {
						setBusy(false);
						setHolding(false);
						setProgress(0);
					}
				};
				confirmRef.current = confirm;

				/** Start the 2-second hold when a primary pointer goes down or Space/Enter is pressed. */
				const beginHold = (event) => {
					if (busy) return;
					if (event !== undefined) {
						if (event.button !== undefined && event.button !== 0) return;
						if (event.cancelable) event.preventDefault();
					}
					if (holdRef.current.active) return;
					const hold = holdRef.current;
					hold.start = performance.now();
					hold.active = true;
					setError(null);
					setProgress(0);
					setHolding(true);
					const tick = (now) => {
						if (!hold.active) return;
						const elapsed = Math.min(1, Math.max(0, (now - hold.start) / HOLD_MS));
						setProgress(easeInOutCubic(elapsed));
						if (elapsed >= 1) {
							hold.active = false;
							hold.raf = 0;
							setHolding(false);
							confirmRef.current();
							return;
						}
						hold.raf = requestAnimationFrame(tick);
					};
					hold.raf = requestAnimationFrame(tick);
				};

				/** Cancel a hold that has not yet lasted HOLD_MS. */
				const cancelHold = () => {
					const hold = holdRef.current;
					if (!hold.active) return;
					stopHoldAnimation(hold);
					setHolding(false);
					setProgress(0);
				};

				/** Finish on pointer/key release: confirm only when the full hold already elapsed. */
				const finishHold = () => {
					const hold = holdRef.current;
					if (!hold.active) return;
					if (performance.now() - hold.start >= HOLD_MS) {
						hold.active = false;
						if (hold.raf !== 0) {
							cancelAnimationFrame(hold.raf);
							hold.raf = 0;
						}
						setProgress(1);
						setHolding(false);
						confirmRef.current();
						return;
					}
					cancelHold();
				};

				const close = () => {
					if (busy) return;
					stopHoldAnimation(holdRef.current);
					setHolding(false);
					setProgress(0);
					store.close();
				};

				const onHoldKeyDown = (event) => {
					if (event.key !== " " && event.key !== "Enter") return;
					event.preventDefault();
					if (event.repeat) return;
					beginHold();
				};

				const onHoldKeyUp = (event) => {
					if (event.key !== " " && event.key !== "Enter") return;
					event.preventDefault();
					finishHold();
				};

				const dangerClass = "dsh-sdel-btn dsh-sdel-danger" + (holding ? " dsh-sdel-holding" : "");
				const buttonLabel = busy ? t("dialog.busy") : holding ? t("dialog.holding") : t("dialog.hold");
				const progressPercent = Math.round(Math.min(1, Math.max(0, progress)) * 100);

				return h("div", { className: "dsh-sdel-root", role: "presentation" },
					h("div", { className: "dsh-sdel-mask", "aria-hidden": true, onClick: close }),
					h("div", {
						ref: dialogRef,
						className: "dsh-sdel-dialog",
						role: "dialog",
						"aria-modal": true,
						"aria-labelledby": "dsh-sdel-title",
						tabIndex: -1
					},
						h("div", { className: "dsh-sdel-head" },
							h("h2", { id: "dsh-sdel-title", className: "dsh-sdel-title" }, t("dialog.title")),
							h("button", { type: "button", className: "dsh-sdel-close", "aria-label": t("dialog.close"), onClick: close, disabled: busy }, h(CloseIcon))),
						h("p", { className: "dsh-sdel-text" }, t("dialog.body", { title: request.displayTitle })),
						h("p", { className: "dsh-sdel-note" }, t("dialog.children")),
						error !== null && h("p", { className: "dsh-sdel-error", role: "alert" }, error),
						h("div", { className: "dsh-sdel-foot" },
							h("button", { type: "button", ref: cancelRef, className: "dsh-sdel-btn", onClick: close, disabled: busy }, t("dialog.cancel")),
							h("button", {
								type: "button",
								className: dangerClass,
								disabled: busy,
								"aria-label": buttonLabel,
								onPointerDown: beginHold,
								onPointerUp: finishHold,
								onPointerCancel: cancelHold,
								onPointerLeave: finishHold,
								onKeyDown: onHoldKeyDown,
								onKeyUp: onHoldKeyUp,
								onClick: (event) => event.preventDefault()
							},
							holding && h("span", {
								className: "dsh-sdel-progress",
								role: "progressbar",
								"aria-label": t("dialog.progressLabel"),
								"aria-valuemin": 0,
								"aria-valuemax": 100,
								"aria-valuenow": progressPercent,
								style: { width: `${progressPercent}%` }
							}),
							h("span", { className: "dsh-sdel-label", "aria-hidden": true }, buttonLabel)))));
			}

			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "session-delete-dialog",
				order: 1000
			}, SessionDeleteDialog));
		}

		return {
			inject: ["contextMenus", "locale", "sessions", "slots"],
			apply
		};
	}
});
