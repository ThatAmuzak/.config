export default function (pi: any) {
  pi.registerCommand("kelpie-navigate-tree", {
    description: "Internal Kelpie session tree navigation bridge",
    handler: async (args: string, ctx: any) => {
      if (!ctx || typeof ctx.navigateTree !== "function") {
        throw new Error("navigateTree is not available in this pi context");
      }
      let payload: any = null;
      const trimmed = String(args || "").trim();
      if (!trimmed) throw new Error("targetId is required");
      if (trimmed.startsWith("{")) {
        payload = JSON.parse(trimmed);
      } else {
        payload = { targetId: trimmed };
      }
      const targetId = typeof payload?.targetId === "string" ? payload.targetId.trim() : "";
      if (!targetId) throw new Error("targetId is required");
      await ctx.navigateTree(targetId, {
        summarize: Boolean(payload.summarize),
        customInstructions:
          typeof payload.customInstructions === "string" ? payload.customInstructions : undefined,
        replaceInstructions: Boolean(payload.replaceInstructions),
        label: typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : undefined,
      });
    },
  });
}
