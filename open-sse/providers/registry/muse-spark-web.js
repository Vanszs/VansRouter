export default {
  id: "muse-spark-web",
  priority: 150,
  alias: "muse-spark-web",
  // "muse" belongs to the Meta Model API provider; this cookie/web variant is
  // addressed by its own id. Reusing the alias made the picker emit
  // `muse/muse-spark` and route it to the wrong provider.
  uiAlias: "muse-spark-web",
  display: {
    name: "Muse Spark Web (Meta AI)",
    icon: "psychology",
    color: "#0064FF",
    textIcon: "MS",
    website: "https://www.meta.ai",
  },
  category: "webCookie",
  authType: "cookie",
  authHint: "Paste your ecto_1_sess= cookie value from meta.ai",
  transport: {
    baseUrl: "https://www.meta.ai/api/graphql",
    format: "muse-spark-web",
    authType: "cookie",
  },
  models: [
    { id: "muse-spark", name: "Muse Spark" },
    { id: "muse-spark-thinking", name: "Muse Spark (Thinking)" },
    { id: "muse-spark-contemplating", name: "Muse Spark (Contemplating)" },
  ],
  passthroughModels: true,
};
