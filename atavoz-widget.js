(() => {
  const launch = document.getElementById("atavozLaunch");
  const panel = document.getElementById("atavozPanel");
  if (!launch || !panel) return;
  const $ = (id) => document.getElementById(id);
  const API = document.querySelector('meta[name="atavoz-api-url"]')?.content?.replace(/\/$/, "") || "http://127.0.0.1:8000";
  const promptKinds = [
    ["summary_short", "Resumo curto"], ["summary_detailed", "Resumo detalhado"],
    ["summary_citations", "Resumo com citações"], ["actions", "Resumo e itens de ação"],
    ["decisions", "Listar decisões"], ["highlights", "Destaques em tópicos"],
    ["tasks", "Gerar tarefas"], ["slides", "Preparar slides"],
  ];
  let recorder = null, stream = null, chunks = [], startedAt = 0, recordingEndedAt = 0, timer = null;
  let meetings = [];
  let googleConnected = false;

  async function token() {
    if (!window.Clerk?.session) throw new Error("Entre no ComGestor novamente para usar o Atavoz.");
    return await window.Clerk.session.getToken();
  }
  async function api(path, options = {}) {
    const accessToken = await token();
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", `Bearer ${accessToken}`);
    const response = await fetch(`${API}${path}`, { ...options, headers });
    let body = {};
    try { body = await response.json(); } catch { /* use status below */ }
    if (!response.ok) throw new Error(body.detail || `Atavoz indisponível (HTTP ${response.status}).`);
    return body;
  }
  function open(value) {
    document.body.classList.toggle("atavoz-open", value);
    panel.setAttribute("aria-hidden", String(!value));
    launch.setAttribute("aria-expanded", String(value));
    if (value) $("atavozMic").focus(); else launch.focus();
    if (value) loadGoogleStatus();
  }
  launch.addEventListener("click", () => open(!document.body.classList.contains("atavoz-open")));
  $("atavozClose").addEventListener("click", () => open(false));
  $("atavozScrim").addEventListener("click", () => open(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("atavoz-open")) open(false);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g") {
      event.preventDefault(); $("atavozMic").click();
    }
  });

  document.querySelectorAll("[data-atavoz-tab]").forEach((tab) => tab.addEventListener("click", () => {
    const minutes = tab.dataset.atavozTab === "minutes";
    document.querySelectorAll("[data-atavoz-tab]").forEach((item) => item.classList.toggle("selected", item === tab));
    $("atavozRecordView").hidden = minutes;
    $("atavozMinutesView").hidden = !minutes;
    if (minutes) loadMeetings();
  }));
  $("atavozRefresh").addEventListener("click", loadMeetings);

  async function loadMeetings() {
    const list = $("atavozRecordings");
    list.replaceChildren();
    $("atavozEmpty").hidden = false;
    $("atavozEmpty").textContent = "Carregando reuniões…";
    try {
      meetings = await api("/api/meetings");
      $("atavozEmpty").hidden = meetings.length > 0;
      $("atavozEmpty").textContent = meetings.length ? "" : "Nenhuma reunião registrada ainda.";
      meetings.forEach((meeting) => {
        const card = createMeetingCard(meeting);
        list.append(card);
        api(`/api/meetings/${encodeURIComponent(meeting.id)}/ai`).then((results) => {
          if (!results.length) return;
          const output = card.querySelector(".atavoz-ai-output");
          output.hidden = false;
          output.textContent = results.map((item) => `${item.request_type.replaceAll("_", " ").toUpperCase()}\n${item.result}`).join("\n\n──────────\n\n");
        }).catch(() => {});
      });
    } catch (error) {
      $("atavozEmpty").hidden = false;
      $("atavozEmpty").textContent = error.message;
    }
  }

  async function loadGoogleStatus() {
    try {
      const status = await api("/api/google/status");
      googleConnected = Boolean(status.connected);
      $("atavozCalendarStatus").textContent = googleConnected ? "Google Agenda conectado." : "Sem conexão: será aberto um evento para revisar e salvar.";
    } catch {
      googleConnected = false;
      $("atavozCalendarStatus").textContent = "A Agenda pode ser aberta para criar o evento manualmente.";
    }
  }

  function googleTemplateUrl(title, organizer, start, end) {
    const format = (date) => date.toISOString().replace(/[-:]|\.\d{3}/g, "");
    const params = new URLSearchParams({
      action: "TEMPLATE", text: title, dates: `${format(new Date(start))}/${format(new Date(Math.max(end, start + 60000)))}`,
      details: organizer ? `Reunião criada pelo Atavoz. Responsável: ${organizer}` : "Reunião criada pelo Atavoz.",
    });
    return `https://calendar.google.com/calendar/render?${params}`;
  }

  function createMeetingCard(meeting) {
    const card = document.createElement("article"); card.className = "atavoz-meeting";
    const head = document.createElement("div"); head.className = "atavoz-meeting-head";
    const info = document.createElement("div");
    const title = document.createElement("strong"); title.textContent = meeting.title;
    const date = document.createElement("small"); date.textContent = new Date(meeting.created_at).toLocaleString("pt-BR");
    info.append(title, date);
    const status = document.createElement("span"); status.className = "atavoz-status";
    status.textContent = meeting.transcript ? "Transcrita" : "Aguardando transcrição";
    head.append(info, status); card.append(head);

    const transcriptToggle = document.createElement("button"); transcriptToggle.type = "button";
    transcriptToggle.className = "atavoz-text-toggle";
    transcriptToggle.textContent = meeting.transcript ? "Ver transcrição" : "Transcrever reunião";
    const transcript = document.createElement("p"); transcript.className = "atavoz-transcript"; transcript.hidden = true;
    transcript.textContent = meeting.transcript || "";
    transcriptToggle.addEventListener("click", async () => {
      if (meeting.transcript) { transcript.hidden = !transcript.hidden; transcriptToggle.textContent = transcript.hidden ? "Ver transcrição" : "Ocultar transcrição"; return; }
      transcriptToggle.disabled = true; transcriptToggle.textContent = "Transcrevendo…";
      try {
        const result = await api(`/api/meetings/${encodeURIComponent(meeting.id)}/transcribe`, { method: "POST" });
        if (!result.transcript) throw new Error(result.message || "Nenhuma fala foi reconhecida.");
        meeting.transcript = result.transcript; status.textContent = "Transcrita"; transcript.textContent = result.transcript;
        transcript.hidden = false; transcriptToggle.textContent = "Ocultar transcrição";
      } catch (error) { transcriptToggle.textContent = "Tentar transcrever novamente"; $("atavozEmpty").hidden = false; $("atavozEmpty").textContent = error.message; }
      finally { transcriptToggle.disabled = false; }
    });
    card.append(transcriptToggle, transcript);

    const aiButtons = document.createElement("div"); aiButtons.className = "atavoz-ai-buttons";
    promptKinds.forEach(([kind, label]) => {
      const button = document.createElement("button"); button.type = "button"; button.textContent = label;
      button.addEventListener("click", () => runAI(meeting, kind, "", button, output)); aiButtons.append(button);
    });
    card.append(aiButtons);
    const questionRow = document.createElement("div"); questionRow.className = "atavoz-question-row";
    const question = document.createElement("input"); question.placeholder = "Pergunte sobre esta reunião…"; question.setAttribute("aria-label", "Pergunta sobre a reunião");
    const ask = document.createElement("button"); ask.type = "button"; ask.textContent = "Perguntar";
    ask.addEventListener("click", () => runAI(meeting, "ask", question.value, ask, output));
    question.addEventListener("keydown", (event) => { if (event.key === "Enter") ask.click(); });
    questionRow.append(question, ask); card.append(questionRow);
    const output = document.createElement("pre"); output.className = "atavoz-ai-output"; output.hidden = true; card.append(output);
    return card;
  }

  async function runAI(meeting, kind, question, button, output) {
    if (kind === "ask" && !question.trim()) { output.hidden = false; output.textContent = "Escreva uma pergunta primeiro."; return; }
    const original = button.textContent; button.disabled = true; button.textContent = "Preparando…";
    output.hidden = false; output.textContent = "A IA está analisando a reunião…";
    try {
      const result = await api(`/api/meetings/${encodeURIComponent(meeting.id)}/ai`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, question }),
      });
      output.textContent = result.result;
    } catch (error) { output.textContent = error.message; }
    finally { button.disabled = false; button.textContent = original; }
  }

  function setRecordingState(active) {
    $("atavozMic").classList.toggle("recording", active);
    $("atavozMic").setAttribute("aria-label", active ? "Finalizar gravação" : "Iniciar gravação");
    $("atavozStop").disabled = !active;
  }
  function stopRecording() {
    if (recorder && recorder.state !== "inactive") { recordingEndedAt = Date.now(); recorder.stop(); }
    clearInterval(timer); setRecordingState(false);
  }
  $("atavozMic").addEventListener("click", async () => {
    if (recorder && recorder.state !== "inactive") { stopRecording(); return; }
    if (!$('atavozTitle').value.trim()) { $("atavozMessage").textContent = "Informe o nome da reunião antes de gravar."; $("atavozTitle").focus(); return; }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { $("atavozMessage").textContent = "Este navegador não oferece suporte à gravação."; return; }
    try {
      await token();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true }); chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = async () => {
        stream?.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        const now = new Date();
        const titleValue = $("atavozTitle").value.trim();
        const organizerValue = $("atavozOrganizer").value.trim();
        const wantsCalendar = $("atavozCalendarEvent").checked;
        const form = new FormData(); form.append("title", titleValue); form.append("organizer", organizerValue);
        form.append("create_google_event_for_meeting", wantsCalendar && googleConnected ? "true" : "false");
        form.append("audio", blob, `reuniao-${now.toISOString().replace(/[:.]/g, "-")}.webm`);
        $("atavozTimer").textContent = "Salvando e transcrevendo…";
        $("atavozHint").textContent = "Mantenha esta janela aberta.";
        $("atavozMessage").textContent = "Enviando o áudio ao Atavoz…";
        try {
          const saved = await api("/api/meetings", { method: "POST", body: form });
          $("atavozTimer").textContent = "Reunião salva";
          $("atavozHint").textContent = saved.transcript ? "Gerando resumo e itens de ação…" : "Áudio salvo; a transcrição pode ser tentada novamente.";
          $("atavozMessage").textContent = saved.transcript ? "Transcrição pronta. Preparando a ata com IA…" : "Áudio salvo. A transcrição pode ser solicitada novamente em Minhas Atas.";
          if (saved.transcript) {
            try {
              await Promise.all(["summary_detailed", "actions"].map((kind) => api(
                `/api/meetings/${encodeURIComponent(saved.id)}/ai`,
                { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind }) },
              )));
              $("atavozHint").textContent = "Transcrição, resumo e tarefas prontos.";
              $("atavozMessage").textContent = "Ata preparada. Abra Minhas Atas para revisar, perguntar ou criar outros formatos.";
            } catch (error) {
              $("atavozHint").textContent = "Transcrição concluída.";
              $("atavozMessage").textContent = `A reunião foi salva; a geração da ata falhou: ${error.message}`;
            }
          }
          if (wantsCalendar && !saved.google_event_id) {
            const link = document.createElement("a"); link.href = googleTemplateUrl(titleValue, organizerValue, startedAt, recordingEndedAt || Date.now());
            link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = "Abrir Google Agenda para revisar e salvar";
            $("atavozMessage").append(" ", link);
          }
          await loadMeetings();
        } catch (error) {
          $("atavozTimer").textContent = "Falha ao salvar"; $("atavozHint").textContent = "O áudio não chegou ao backend.";
          $("atavozMessage").textContent = error.message;
        }
      };
      recorder.start(); startedAt = Date.now(); recordingEndedAt = 0; setRecordingState(true);
      $("atavozTimer").textContent = "00:00"; $("atavozHint").textContent = "Gravação em andamento"; $("atavozMessage").textContent = "";
      timer = setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        $("atavozTimer").textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
      }, 500);
    } catch (error) { $("atavozMessage").textContent = error.message || "Não foi possível acessar o microfone."; }
  });
  $("atavozStop").addEventListener("click", stopRecording);
})();
