(function () {
  if (window.leadfinder) return;
  document.documentElement.dataset.mode = "web";

  const listeners = { status: new Set(), lead: new Set(), leads: new Set() };

  function emit(name, payload) {
    for (const callback of listeners[name]) callback(payload);
  }

  function on(name, callback) {
    listeners[name].add(callback);
    return () => listeners[name].delete(callback);
  }

  async function post(url, body) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body || {})
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      window.location.href = "/";
      return data;
    }
    if (!response.ok && data && data.error) {
      const error = new Error(data.error);
      error.payload = data;
      throw error;
    }
    return data;
  }

  const events = new EventSource("/api/events");
  for (const name of ["status", "lead", "leads"]) {
    events.addEventListener(name, (event) => {
      try { emit(name, JSON.parse(event.data)); } catch { /* ignore a bad frame */ }
    });
  }

  window.leadfinder = {
    bootstrap: () => fetch("/api/bootstrap", { headers: { Accept: "application/json" } }).then((response) => {
      if (response.status === 401) window.location.href = "/";
      return response.json();
    }),
    leadsFor: (country) => post("/api/leads", { country }),
    start: (payload) => post("/api/start", payload || {}),
    stop: () => post("/api/stop", {}),
    saveProxy: (value) => post("/api/proxy", { value }),
    saveExperience: (value) => post("/api/experience", { value }),
    checkProxy: (value) => post("/api/proxy/check", { value }),
    exportFile: async (payload) => {
      const country = payload && payload.country ? payload.country : "";
      const response = await fetch(`/api/export.xlsx?country=${encodeURIComponent(country)}`);
      if (response.status === 401) {
        window.location.href = "/";
        return { ok: false };
      }
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        return { ok: false, error: data.error || "Не удалось скачать" };
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const named = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") || "");
      link.href = url;
      link.download = named ? named[1] : "leads.xlsx";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      return { ok: true };
    },
    clearLeads: () => {
      if (!window.confirm("Удалить всех найденных лидов?")) return Promise.resolve({ ok: false, canceled: true });
      return post("/api/clear-leads", { confirm: true });
    },
    resetMemory: () => {
      if (!window.confirm("Поиск начнётся с начала. Найденные лиды останутся.")) return Promise.resolve({ ok: false, canceled: true });
      return post("/api/reset-memory", { confirm: true });
    },
    checkUpdate: () => Promise.resolve({ ok: true, update: false }),
    installUpdate: () => Promise.resolve({ ok: false }),
    openUrl: (raw) => {
      let url;
      try { url = new URL(String(raw)); } catch { return; }
      if (url.protocol !== "https:" || !/(^|\.)myfxbook\.com$/.test(url.hostname)) return;
      window.open(url.toString(), "_blank", "noopener");
    },
    onStatus: (callback) => on("status", callback),
    onLead: (callback) => on("lead", callback),
    onLeads: (callback) => on("leads", callback)
  };
})();
