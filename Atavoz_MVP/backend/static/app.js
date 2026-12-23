let recorder=null, chunks=[], startTime=0, recordingEndedAt=0, interval=null, clerk=null, userButtonMounted=false, googleConnected=false;
const calendarScope="https://www.googleapis.com/auth/calendar.events";
const el=id=>document.getElementById(id);
function message(text,isError=false){el("message").textContent=text;el("message").style.color=isError?"#b33b3b":"#16845b";}
function messageWithCalendarLink(text,url,isError=false){
  const status=el("message");
  status.replaceChildren(document.createTextNode(text+" "));
  const link=document.createElement("a");
  link.href=url;link.target="_blank";link.rel="noopener noreferrer";
  link.textContent="Abrir Google Agenda para revisar e salvar";
  status.append(link);status.style.color=isError?"#b33b3b":"#16845b";
}
function tick(){const s=Math.floor((Date.now()-startTime)/1000);el("timer").textContent=String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0");}
function calendarTemplateUrl(title,organizer,startedAt,endedAt){
  const start=new Date(startedAt);
  const end=new Date(Math.max(endedAt,startedAt+60_000));
  const calendarDate=date=>date.toISOString().replace(/[-:]|\.\d{3}/g,"");
  const details=["Reunião criada pelo Atavoz.",organizer?`Responsável: ${organizer}`:""].filter(Boolean).join("\n");
  const params=new URLSearchParams({
    action:"TEMPLATE",
    text:title,
    dates:`${calendarDate(start)}/${calendarDate(end)}`,
    details
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

function loadScript(src,attributes={}){
  return new Promise((resolve,reject)=>{
    const script=document.createElement("script");
    script.src=src;script.async=true;script.crossOrigin="anonymous";
    Object.entries(attributes).forEach(([name,value])=>script.setAttribute(name,value));
    script.onload=resolve;script.onerror=()=>reject(new Error("Não foi possível carregar o Clerk."));
    document.head.appendChild(script);
  });
}

async function apiFetch(url,options={}){
  const token=await clerk.session?.getToken();
  if(!token)throw new Error("Sua sessão expirou. Entre novamente.");
  const headers=new Headers(options.headers||{});
  headers.set("Authorization","Bearer "+token);
  const response=await fetch(url,{...options,headers});
  const data=await response.json();
  if(!response.ok)throw new Error(data.detail||"Falha ao comunicar com o servidor.");
  return data;
}

async function startAuthenticatedApp(){
  el("auth-required").hidden=true;
  el("app-content").hidden=false;
  if(!userButtonMounted){
    el("clerk-user-button").replaceChildren();
    clerk.mountUserButton(el("clerk-user-button"),{
      userProfileProps:{additionalOAuthScopes:{google:[calendarScope]}}
    });
    userButtonMounted=true;
  }
  await Promise.all([loadMeetings(),loadGoogleStatus()]);
}

async function initializeClerk(){
  try{
    const configResponse=await fetch("/api/config");
    const config=await configResponse.json();
    if(!config.clerk_enabled)throw new Error("Chaves do Clerk não configuradas no backend/.env.");
    const domain=config.clerk_frontend_api_url;
    await loadScript(domain+"/npm/@clerk/ui@1/dist/ui.browser.js");
    await loadScript(domain+"/npm/@clerk/clerk-js@6/dist/clerk.browser.js",{
      "data-clerk-publishable-key":config.clerk_publishable_key
    });
    clerk=window.Clerk;
    if(!clerk)throw new Error("O Clerk não inicializou corretamente.");
    await clerk.load({ui:{ClerkUI:window.__internal_ClerkUICtor}});
    if(clerk.isSignedIn)await startAuthenticatedApp();
    else clerk.mountSignIn(el("clerk-sign-in"));
    clerk.addListener(({session})=>{
      if(session&&!userButtonMounted)startAuthenticatedApp();
      if(!session){el("app-content").hidden=true;el("auth-required").hidden=false;userButtonMounted=false;}
    });
  }catch(e){
    el("auth-message").textContent=e.message;
    el("auth-message").style.color="#b33b3b";
  }
}

el("start").addEventListener("click",async()=>{
  if(!el("title").value.trim()){message("Informe o nome da reunião.",true);return;}
  if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){message("Seu navegador não oferece suporte à gravação. Atualize o Chrome ou Edge.",true);return;}
  try{
    const stream=await navigator.mediaDevices.getUserMedia({audio:true});
    chunks=[];
    recorder=new MediaRecorder(stream);
    recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
    recorder.onstop=async()=>{
      clearInterval(interval);stream.getTracks().forEach(t=>t.stop());
      el("indicator").classList.remove("active");el("hint").textContent="Enviando áudio…";
      const blob=new Blob(chunks,{type:recorder.mimeType||"audio/webm"});
      await saveAudio(blob,startTime,recordingEndedAt||Date.now());
    };
    recorder.start(1000);startTime=Date.now();recordingEndedAt=0;interval=setInterval(tick,500);
    el("indicator").classList.add("active");el("hint").textContent="Gravação em andamento";
    el("status").textContent="Gravando";el("start").disabled=true;el("stop").disabled=false;
    message("Gravação iniciada. Confirme que todos os participantes foram informados.");
  }catch(e){message("Não foi possível acessar o microfone. Verifique a permissão do navegador.",true);}
});

el("stop").addEventListener("click",()=>{
  if(recorder&&recorder.state!=="inactive"){recordingEndedAt=Date.now();recorder.stop();el("start").disabled=false;el("stop").disabled=true;el("status").textContent="Processando";}
});

async function saveAudio(blob,recordedStart,recordedEnd){
  const form=new FormData();
  form.append("title",el("title").value.trim());
  form.append("organizer",el("organizer").value.trim());
  const wantsCalendarEvent=el("create-google-event").checked;
  form.append("create_google_event_for_meeting",wantsCalendarEvent&&googleConnected ? "true" : "false");
  form.append("audio",blob,"reuniao.webm");
  try{
    const data=await apiFetch("/api/meetings",{method:"POST",body:form});
    el("status").textContent="Salvo";el("hint").textContent="Gravação armazenada";
    const transcriptionFailed=data.status==="audio_saved_transcription_error"||data.status==="audio_saved_transcription_not_installed";
    if(data.google_event_id){
      message(`${transcriptionMessage(data.status)} Evento criado no Google Agenda.`,transcriptionFailed);
    }else if(wantsCalendarEvent){
      const url=calendarTemplateUrl(data.title,el("organizer").value.trim(),recordedStart,recordedEnd);
      messageWithCalendarLink(`${transcriptionMessage(data.status)} Revise e salve o evento no Google Agenda:`,url,transcriptionFailed);
    }else{
      message(transcriptionMessage(data.status),transcriptionFailed);
    }
    el("timer").textContent="00:00";await loadMeetings();
  }catch(e){el("status").textContent="Erro";el("hint").textContent="Não foi possível salvar";message(e.message,true);}
}

function labelStatus(s){
  return ({transcribed:"Transcrito",audio_saved:"Áudio salvo",audio_saved_transcription_not_installed:"Áudio salvo · transcrição não instalada",audio_saved_transcription_error:"Áudio salvo · erro na transcrição"})[s]||s;
}
function transcriptionMessage(status){
  return ({
    transcribed:"Áudio salvo e transcrito.",
    audio_saved:"Áudio salvo; nenhum texto foi gerado.",
    audio_saved_transcription_not_installed:"Áudio salvo, mas faster-whisper não está instalado neste servidor.",
    audio_saved_transcription_error:"Áudio salvo, mas a transcrição falhou. Consulte os logs do servidor."
  })[status]||"Áudio salvo.";
}

async function loadMeetings(){
  try{
    const items=await apiFetch("/api/meetings");
    const container=el("meetings");container.innerHTML="";
    if(!items.length){container.innerHTML='<div class="empty">Nenhuma reunião registrada ainda.</div>';return;}
    for(const item of items){
      const card=document.createElement("article");card.className="meeting";
      const toggle=document.createElement("button");toggle.type="button";toggle.className="meeting-toggle";
      toggle.setAttribute("aria-expanded","false");
      const title=document.createElement("h3");title.textContent=item.title;
      const meta=document.createElement("div");meta.className="meta";
      meta.textContent=meetingMeta(item);
      toggle.append(title,meta);

      const details=document.createElement("div");details.className="meeting-details";details.hidden=true;
      if(item.transcript){
        const transcript=document.createElement("p");transcript.className="transcript";transcript.textContent=item.transcript;
        details.append(transcript);
      }else{
        const actions=document.createElement("div");actions.className="meeting-actions";
        const transcribe=document.createElement("button");transcribe.type="button";transcribe.className="link-button";transcribe.textContent="Transcrever áudio";
        const feedback=document.createElement("p");feedback.className="transcription-feedback";feedback.setAttribute("role","status");
        transcribe.addEventListener("click",()=>transcribeMeeting(item,transcribe,actions,meta,feedback));
        actions.append(transcribe,feedback);details.append(actions);
      }
      toggle.addEventListener("click",()=>{
        const expanded=toggle.getAttribute("aria-expanded")==="true";
        toggle.setAttribute("aria-expanded",String(!expanded));details.hidden=expanded;
      });
      card.append(toggle,details);
      container.append(card);
    }
  }catch(e){
    const error=document.createElement("div");error.className="empty";error.textContent=e.message;
    el("meetings").replaceChildren(error);
  }
}

function meetingMeta(item,status=item.status){
  return new Date(item.created_at).toLocaleString("pt-BR")+(item.organizer?" · "+item.organizer:"")+" · "+labelStatus(status);
}

async function transcribeMeeting(item,button,actions,meta,feedback){
  button.disabled=true;button.textContent="Transcrevendo…";
  feedback.textContent="Transcrevendo o áudio. A primeira execução pode demorar.";
  try{
    const result=await apiFetch(`/api/meetings/${encodeURIComponent(item.id)}/transcribe`,{method:"POST"});
    meta.textContent=meetingMeta(item,result.status);
    if(result.transcript){
      const transcript=document.createElement("p");transcript.className="transcript";transcript.textContent=result.transcript;
      actions.parentElement.replaceChildren(transcript);
    }else{
      feedback.textContent=result.message||"Nenhuma fala foi detectada no áudio.";
      button.disabled=false;button.textContent="Tentar novamente";
    }
  }catch(e){
    feedback.textContent=e.message;button.disabled=false;button.textContent="Tentar novamente";
  }
}

async function loadGoogleStatus(){
  const box=el("google-status");
  try{
    const status=await apiFetch("/api/google/status");
    googleConnected=!!status.connected;
    box.innerHTML="";
    const text=document.createElement("span");
    text.textContent=status.connected
      ?"Google Agenda conectado"
      :`${status.message||"Google Agenda desconectado."} Eventos manuais podem ser preparados para revisar e salvar.`;
    box.append(text);
    if(status.configured&&!status.connected){
      const connect=document.createElement("button");connect.type="button";connect.className="link-button";connect.textContent="Conectar Agenda";
      connect.addEventListener("click",()=>clerk.openUserProfile());
      box.append(connect);
    }
    el("create-google-event").disabled=false;
    el("refresh-google").disabled=!status.connected;
  }catch(e){
    googleConnected=false;
    box.textContent=`Sincronização automática indisponível: ${e.message} Eventos manuais podem ser preparados para revisar e salvar.`;
    el("create-google-event").disabled=false;
    el("refresh-google").disabled=true;
    el("google-events").textContent="A listagem de eventos existentes requer a conexão OAuth do Google.";
  }
}

async function syncGoogleEvents(){
  const container=el("google-events");
  try{
    const events=await apiFetch("/api/google/events/sync",{method:"POST"});
    container.innerHTML="";
    if(!events.length){container.innerHTML='<div class="empty">Nenhum evento futuro encontrado na Agenda Google.</div>';return;}
    for(const event of events){
      const card=document.createElement("article");card.className="meeting";
      const title=document.createElement("h3");title.textContent=event.summary;
      const meta=document.createElement("div");meta.className="meta";
      meta.textContent=new Date(event.start_at).toLocaleString("pt-BR");
      card.append(title,meta);
      if(event.description){const p=document.createElement("p");p.className="transcript";p.textContent=event.description;card.append(p);}
      container.append(card);
    }
  }catch(e){container.innerHTML='<div class="empty">'+e.message+'</div>';}
}

el("refresh").addEventListener("click",loadMeetings);
el("refresh-google").addEventListener("click",syncGoogleEvents);
initializeClerk();
