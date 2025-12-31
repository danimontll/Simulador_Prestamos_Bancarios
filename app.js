const $ = (id) => document.getElementById(id);
const money = (x) => Number(x).toLocaleString("es-EC", { style: "currency", currency: "USD" });
const num = (x) => Number(x).toLocaleString("es-EC", { maximumFractionDigits: 6 });
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let state = {
  tabla: [],
  cuotaBase: 0,
  iMensual: 0,
  ingreso: 0,
  stepIndex: 0,
  charts: { saldo: null, pie: null },
  network: null,
  playTimer: null,
  lastMeta: null,
  scenarios: null,
  events: [], // lista de eventos discretos
  states: [], // estados por mes
};

// ------------------------------
// Perfiles (simulación)
// ------------------------------
const LOAN_PROFILES = {
  consumo:     { tasaMin: 14, tasaMax: 40, plazoMin: 6,  plazoMax: 60,  plazoSugerido: 24,  tasaBase: 22 },
  vehicular:   { tasaMin: 10, tasaMax: 25, plazoMin: 12, plazoMax: 84,  plazoSugerido: 48,  tasaBase: 16 },
  hipotecario: { tasaMin: 6,  tasaMax: 14, plazoMin: 60, plazoMax: 360, plazoSugerido: 240, tasaBase: 9  },
  estudiantil: { tasaMin: 6,  tasaMax: 18, plazoMin: 12, plazoMax: 120, plazoSugerido: 60,  tasaBase: 12 },
};

const SCORE_ADJ_TASA = { alto: -2.0, medio: 0.0, bajo: 3.5 };

// “Puntaje” de riesgo (simulado) para límites y aprobación
function historyPenalty(hist) {
  let p = 0;
  if (hist.atrasos) p += 2.0;
  if (hist.deudas)  p += 1.2;
  if (hist.corto)   p += 0.8;
  return p;
}

// ------------------------------
// Cálculo método francés (cuota fija)
// R = C0 * [i(1+i)^n] / [(1+i)^n - 1]
// ------------------------------
function cuotaFrances(balance, tasaAnual, mesesRestantes) {
  const i = tasaAnual / 100 / 12;
  if (i === 0) return balance / mesesRestantes;
  const factor = Math.pow(1 + i, mesesRestantes);
  return balance * (i * factor) / (factor - 1);
}

// ------------------------------
// Motor discreto por eventos (mes a mes)
// - Permite: pago parcial, no pago, extra único, cambio tasa, refinanciar
// - Sigue “francés” porque cada tramo calcula cuota fija con balance y meses restantes
// ------------------------------
function eventMap(events) {
  const m = new Map();
  for (const ev of events) {
    if (!m.has(ev.k)) m.set(ev.k, []);
    m.get(ev.k).push(ev);
  }
  return m;
}

function simulateLoan(meta, events) {
  const { capital, tasa, meses, extraMensual } = meta;
  const m = eventMap(events || []);

  let balance = capital;
  let tasaActual = tasa;
  let mesesRestantes = meses;

  const tabla = [];
  const logs = [];

  // cuota del tramo inicial
  let R = cuotaFrances(balance, tasaActual, mesesRestantes);

  for (let k = 1; k <= 2000; k++) { // límite duro por seguridad
    if (mesesRestantes <= 0 || balance <= 1e-8) break;

    // Aplicar eventos que cambian parámetros antes de calcular el mes
    const evs = m.get(k) || [];
    let eventoStr = "";

    for (const ev of evs) {
      if (ev.type === "cambio_tasa") {
        tasaActual = Math.max(0, ev.value);
        R = cuotaFrances(balance, tasaActual, mesesRestantes);
        eventoStr += `Cambio tasa→${tasaActual.toFixed(2)}% | `;
        logs.push(`Mes ${k}: cambio de tasa a ${tasaActual.toFixed(2)}% anual (recalcula cuota)`);
      }

      if (ev.type === "refinanciar") {
        // value = nueva tasa, value2 = nuevo plazo desde k
        tasaActual = Math.max(0, ev.value);
        mesesRestantes = Math.max(1, Math.round(ev.value2));
        R = cuotaFrances(balance, tasaActual, mesesRestantes);
        eventoStr += `Refinancia→${tasaActual.toFixed(2)}% y ${mesesRestantes}m | `;
        logs.push(`Mes ${k}: refinanciación a ${tasaActual.toFixed(2)}% y ${mesesRestantes} meses`);
      }
    }

    const i = tasaActual / 100 / 12;
    const Sk = balance;
    const Ik = Sk * i;

    // pago base del mes (francés + extra mensual)
    let pagoDeseado = R + extraMensual;
    let pagoReal = pagoDeseado;

    // eventos que afectan pago del mes
    for (const ev of evs) {
      if (ev.type === "no_pago") {
        pagoReal = 0;
        eventoStr += `No pago | `;
        logs.push(`Mes ${k}: no se realizó pago`);
      }
      if (ev.type === "pago_parcial") {
        const pct = clamp(ev.value, 0, 100);
        pagoReal = pagoDeseado * (pct / 100);
        eventoStr += `Pago parcial ${pct}% | `;
        logs.push(`Mes ${k}: pago parcial del ${pct}%`);
      }
      if (ev.type === "extra_unico") {
        const add = Math.max(0, ev.value);
        pagoReal += add;
        eventoStr += `Extra único ${add.toFixed(2)} | `;
        logs.push(`Mes ${k}: extra único de ${money(add)}`);
      }
    }

    // amortización (si pago no cubre interés puede ser 0)
    let Ak = pagoReal - Ik;
    if (Ak < 0) Ak = 0;

    // cierre si se pasa
    if (Ak > Sk) {
      Ak = Sk;
      pagoReal = Ik + Ak;
    }

    const Sk1 = Sk - Ak;

    // si no se paga, en banco real: interés se capitaliza (aumenta deuda)
    // Como estamos usando S(k+1)=S(k)(1+i)-Pago_k:
    // Si pagoReal=0 => Sk1 = Sk - max(0, -Ik)?? No.
    // Entonces aplicamos la forma correcta:
    // Balance después = Sk + Ik - PagoReal, pero Ak ya tiene lógica
    // Para consistencia:
    const balanceAfter = Sk + Ik - pagoReal;
    const finalSk1 = Math.max(0, balanceAfter);

    // Deuda puede subir si pagoReal < Ik
    balance = finalSk1;

    // actualizar meses restantes
    mesesRestantes -= 1;

    // si no hubo refinanciación ni cambio tasa en este mes, R se mantiene fijo del tramo,
    // pero si saldo se liquidó antes, se ajusta en cierre.
    // Si te liquidaste, terminamos.
    const row = {
      k,
      estado: "", // se rellena luego
      Sk,
      Ik,
      Ak: Math.max(0, Sk - balance), // amortización real de saldo
      pagoTotal: pagoReal,
      Sk1: balance,
      tasaAnual: tasaActual,
      R_tramo: R,
      evento: eventoStr ? eventoStr.slice(0, -3) : ""
    };

    tabla.push(row);

    if (balance <= 1e-8) break;
    if (k >= meta.meses + 600) break; // evita loops extraños si eventos hacen crecer indefinidamente
  }

  return { tabla, logs };
}

// ------------------------------
// Tabs
// ------------------------------
document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tabpage").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    $(btn.dataset.tab).classList.add("active");
  });
});
function goTab(tabId) {
  document.querySelector(`.tab[data-tab="${tabId}"]`)?.click();
}

// ------------------------------
// Sugerencias + límite + decisión simulada
// ------------------------------
function computeSuggestion(meta) {
  const prof = LOAN_PROFILES[meta.tipo];
  const hp = historyPenalty(meta.hist);
  let tasaSug = prof.tasaBase + SCORE_ADJ_TASA[meta.score] + hp;
  tasaSug = clamp(tasaSug, prof.tasaMin, prof.tasaMax);

  let plazoSug = prof.plazoSugerido;
  if (meta.score === "bajo") plazoSug = Math.max(prof.plazoMin, Math.round(plazoSug * 0.85));
  if (hp >= 2.5) plazoSug = Math.max(prof.plazoMin, Math.round(plazoSug * 0.85));

  return { tasaSug, plazoSug, prof, hp };
}

// intervalo/límite de capital según score+historial (simulado)
function maxCapitalAllowed(meta) {
  // base por tipo (monto típico)
  const baseByType = {
    consumo: 12000,
    vehicular: 20000,
    hipotecario: 120000,
    estudiantil: 15000
  };

  const base = baseByType[meta.tipo] || 10000;
  const hp = historyPenalty(meta.hist);

  // factor por score
  let fScore = 1.0;
  if (meta.score === "alto") fScore = 1.35;
  if (meta.score === "medio") fScore = 1.0;
  if (meta.score === "bajo") fScore = 0.65;

  // penalización por historial
  const fHist = clamp(1.0 - (hp * 0.12), 0.45, 1.0);

  // factor por ingreso (capacidad)
  // simple: máximo aproximado = ingreso * factor * meses/12 (una regla de negocio simulada)
  const income = meta.ingreso || 0;
  let byIncome = Infinity;
  if (income > 0) {
    const capFactor = meta.tipo === "hipotecario" ? 120 : 24; // hipotecario permite más
    byIncome = income * capFactor * 0.7; // 70% del factor
  }

  const lim = Math.min(base * fScore * fHist, byIncome);
  return Math.max(500, lim);
}

// decisión simulada (NO real)
function decisionSimulada(meta, cuotaEstimada) {
  const hp = historyPenalty(meta.hist);
  const pct = meta.ingreso > 0 ? (cuotaEstimada / meta.ingreso) * 100 : null;

  // reglas: (ejemplo) score bajo + hp alto => no recomendado
  if (meta.score === "bajo" && hp >= 2.5) return { label: "No recomendado", reason: "Score bajo + historial de riesgo simulado." };

  if (pct != null && pct > 45) return { label: "No recomendado", reason: "La cuota supera ~45% del ingreso (alto esfuerzo)." };

  if (meta.score === "bajo" || hp >= 2.0 || (pct != null && pct > 35)) {
    return { label: "Condicional", reason: "Riesgo medio/alto: requeriría mejores condiciones (más plazo, menor monto o garante)." };
  }

  return { label: "Aceptable", reason: "Riesgo simulado manejable y esfuerzo de pago razonable." };
}

function updateSuggestionPill() {
  const meta = readMetaFromUI();
  const s = computeSuggestion(meta);
  const lim = maxCapitalAllowed(meta);
  $("pillSug").textContent = `Sugerido: ${s.tasaSug.toFixed(2)}% | ${s.plazoSug} meses | Límite≈${money(lim)}`;
}

function readMetaFromUI() {
  return {
    tipo: $("tipo").value,
    score: $("score").value,
    hist: {
      atrasos: $("h_atrasos").checked,
      deudas: $("h_deudas").checked,
      corto: $("h_corto").checked
    },
    ingreso: Number($("ingreso").value || 0),
    capital: Number($("capital").value),
    tasa: Number($("tasa").value),
    meses: Number($("meses").value),
    extraMensual: Number($("extra").value || 0),
    modoGrafo: $("modoGrafo").value
  };
}

$("btnSugerir").addEventListener("click", () => {
  const meta = readMetaFromUI();
  const s = computeSuggestion(meta);
  $("tasa").value = s.tasaSug.toFixed(2);
  $("meses").value = s.plazoSug;
});

["tipo","score","h_atrasos","h_deudas","h_corto","ingreso"].forEach(id => {
  $(id).addEventListener("change", updateSuggestionPill);
});
updateSuggestionPill();

// ------------------------------
// Semáforo financiero
// ------------------------------
function semaforo(pct) {
  const dot = $("riskDot");
  const title = $("riskTitle");
  const msg = $("riskMsg");
  dot.style.background = "#a0a0a0";

  if (pct == null) {
    title.textContent = "Semáforo financiero";
    msg.textContent = "Ingresa tu ingreso mensual para evaluar el esfuerzo de pago.";
    return;
  }

  if (pct < 30) {
    dot.style.background = "#2ecc71";
    title.textContent = "Esfuerzo bajo";
    msg.textContent = "La cuota es menor al 30% del ingreso: suele ser manejable.";
  } else if (pct < 40) {
    dot.style.background = "#f1c40f";
    title.textContent = "Esfuerzo medio";
    msg.textContent = "Entre 30% y 40%: considera un colchón para imprevistos.";
  } else {
    dot.style.background = "#e74c3c";
    title.textContent = "Esfuerzo alto";
    msg.textContent = "Mayor al 40%: evalúa reducir monto/plazo, o mejorar condiciones.";
  }
}

// ------------------------------
// Máquina de estados (autómata) según pago vs cuota del tramo
// Estados: AL_DIA, EN_RIESGO, ATRASO, MORA, REESTRUCTURADO, CANCELADO
// ------------------------------
function computeStates(tabla) {
  let current = "AL_DIA";
  const out = [];

  for (const row of tabla) {
    const pago = row.pagoTotal;
    const cuota = row.R_tramo; // cuota del tramo (sin extra)
    const ratio = cuota > 0 ? (pago / cuota) : 1;

    const hasRefi = (row.evento || "").toLowerCase().includes("refinancia");

    let cond = "";
    if (row.Sk1 <= 1e-8) {
      current = "CANCELADO";
      cond = "Saldo ≈ 0 (préstamo cancelado)";
    } else if (hasRefi) {
      current = "REESTRUCTURADO";
      cond = "Se aplicó refinanciación (cambia tasa/plazo)";
    } else if (pago <= 0.01) {
      // no pago
      if (current === "ATRASO") current = "MORA";
      else if (current === "EN_RIESGO") current = "ATRASO";
      else if (current === "AL_DIA") current = "EN_RIESGO";
      else if (current === "MORA") current = "MORA";
      cond = "No hubo pago (evento o decisión)";
    } else if (ratio < 0.8) {
      current = "EN_RIESGO";
      cond = "Pago parcial (<80% de la cuota)";
    } else {
      // pagó bien
      if (current === "MORA") current = "ATRASO";
      else if (current === "ATRASO") current = "EN_RIESGO";
      else current = "AL_DIA";
      cond = "Pago suficiente (≥80% de la cuota)";
    }

    out.push({ k: row.k, estado: current, cond });
  }

  return out;
}

function niceState(s) {
  return {
    AL_DIA: "Al día",
    EN_RIESGO: "En riesgo",
    ATRASO: "Atraso",
    MORA: "Mora",
    REESTRUCTURADO: "Reestructurado",
    CANCELADO: "Cancelado"
  }[s] || s;
}

// ------------------------------
// Render Tabla
// ------------------------------
function renderTabla(tabla, states) {
  const tbody = $("tbody");
  tbody.innerHTML = "";
  for (const row of tabla) {
    const st = states.find(x => x.k === row.k)?.estado || "";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${row.k}</td>
      <td>${niceState(st)}</td>
      <td>${money(row.Sk)}</td>
      <td>${money(row.Ik)}</td>
      <td>${money(row.Ak)}</td>
      <td>${money(row.pagoTotal)}</td>
      <td>${money(row.Sk1)}</td>
      <td style="text-align:left">${row.evento || ""}</td>
    `;
    tbody.appendChild(tr);
  }
}

// ------------------------------
// Charts
// ------------------------------
function totales(tabla) {
  let interes = 0, pagado = 0, amort = 0;
  for (const f of tabla) {
    interes += f.Ik;
    pagado += f.pagoTotal;
    amort += f.Ak;
  }
  return { interes, pagado, amort };
}

function renderCharts(tabla) {
  const labels = tabla.map(x => `Mes ${x.k}`);
  const saldo = tabla.map(x => x.Sk1);
  const totals = totales(tabla);

  const c1 = $("chartSaldo");
  if (state.charts.saldo) state.charts.saldo.destroy();
  state.charts.saldo = new Chart(c1, {
    type: "line",
    data: { labels, datasets: [{ label: "Saldo al final del mes", data: saldo }] },
    options: { responsive: true }
  });

  const c2 = $("chartPie");
  if (state.charts.pie) state.charts.pie.destroy();
  state.charts.pie = new Chart(c2, {
    type: "pie",
    data: {
      labels: ["Intereses (costo)", "Capital amortizado (deuda real)"],
      datasets: [{ data: [totals.interes, totals.amort] }]
    },
    options: { responsive: true }
  });
}

// ------------------------------
// Recurrencia paso a paso
// ------------------------------
function renderPaso(idx) {
  const t = state.tabla;
  if (!t.length) {
    $("stepPill").textContent = "k=—";
    $("stepBox").textContent = "Genera una simulación para ver el paso a paso.";
    return;
  }

  const safeIdx = Math.max(0, Math.min(idx, t.length - 1));
  state.stepIndex = safeIdx;

  const r = t[safeIdx];
  $("stepPill").textContent = `k=${r.k}`;

  const i = r.tasaAnual / 100 / 12;
  const expr = `Sₖ₊₁ = Sₖ(1+i) − Pagoₖ`;
  const sub = `Sₖ₊₁ = ${money(r.Sk)}(1+${num(i)}) − ${money(r.pagoTotal)}`;

  $("stepBox").innerHTML = `
    <div><b>📌 Mes k=${r.k} (paso discreto)</b></div>
    <div class="muted" style="margin-top:8px">
      <div><b>Saldo inicial:</b> S<sub>k</sub> = ${money(r.Sk)}</div>
      <div><b>Tasa mensual:</b> i = ${num(i)} (desde tasa anual ${r.tasaAnual.toFixed(2)}%)</div>
      <div><b>Interés:</b> I<sub>k</sub> = S<sub>k</sub>·i = ${money(r.Ik)}</div>
      <div><b>Pago del mes:</b> Pago<sub>k</sub> = ${money(r.pagoTotal)} ${r.evento ? `(evento: ${r.evento})` : ""}</div>

      <hr style="border:0;border-top:1px solid rgba(221,230,243,1);margin:10px 0">

      <div><b>Regla:</b> ${expr}</div>
      <div><b>Sustitución:</b> ${sub}</div>
      <div><b>Resultado:</b> S<sub>k+1</sub> = ${money(r.Sk1)}</div>
      <div style="margin-top:8px">
        <b>Vida real:</b> los bancos recalculan tu deuda por periodos; si no pagas, la deuda puede subir.
      </div>
    </div>
  `;

  if (state.network && state.lastMeta?.modoGrafo === "arbol_lineal") {
    state.network.selectNodes([r.k]);
    state.network.focus(r.k, { scale: 1.12, animation: true });
  }
}

// ------------------------------
// Recomendaciones + reglas lógicas evaluadas
// ------------------------------
function buildRules(meta, cuotaEst) {
  const hp = historyPenalty(meta.hist);
  const pct = meta.ingreso > 0 ? (cuotaEst / meta.ingreso) * 100 : null;
  const lim = maxCapitalAllowed(meta);

  const props = {
    P: pct != null && pct > 40,                 // cuota pesada
    Q: meta.score === "bajo",                   // score bajo
    R: hp >= 2.5,                               // historial riesgoso
    S: meta.capital > lim                       // excede límite
  };

  const rules = [
    {
      name: "R1: (Q ∧ R) ⇒ No recomendado",
      when: props.Q && props.R,
      explain: "Si el score es bajo y además el historial simulado es riesgoso, el riesgo es alto."
    },
    {
      name: "R2: (P) ⇒ Riesgo alto (esfuerzo de pago)",
      when: props.P,
      explain: "Si la cuota supera ~40% del ingreso, el esfuerzo es alto."
    },
    {
      name: "R3: (S) ⇒ Monto fuera de rango",
      when: props.S,
      explain: "El monto solicitado supera el límite sugerido por score/historial."
    },
    {
      name: "R4: (¬P ∧ ¬Q ∧ ¬R) ⇒ Aceptable",
      when: (!props.P) && (!props.Q) && (!props.R),
      explain: "Cuando no hay señales fuertes de riesgo, la simulación lo clasifica como aceptable."
    }
  ];

  return { rules, props, pct, lim, hp };
}

function recomendaciones(meta, cuotaEst) {
  const box = $("adviceBox");
  const t = state.tabla;
  if (!t.length) {
    box.textContent = "Genera una simulación para ver recomendaciones.";
    return;
  }

  const totals = totales(t);
  const { pct, lim } = buildRules(meta, cuotaEst);
  const items = [];

  items.push(`• Esto es discreto: un mes = un paso. El saldo es una sucesión S₁, S₂, …`);
  items.push(`• La recurrencia es: Sₖ₊₁ = Sₖ(1+i) − Pagoₖ.`);
  items.push(`• Interés total estimado: <b>${money(totals.interes)}</b>. Total pagado: <b>${money(totals.pagado)}</b>.`);
  items.push(`• Meses simulados (nodos): <b>${t.length}</b>.`);
  items.push(`• Límite de monto por score/historial (simulado): <b>${money(lim)}</b>.`);

  if (pct == null) items.push(`• Ingresa tu ingreso para medir esfuerzo (recomendado).`);
  else if (pct < 30) items.push(`• Cuota ≈ <b>${pct.toFixed(1)}%</b> del ingreso: manejable.`);
  else if (pct < 40) items.push(`• Cuota ≈ <b>${pct.toFixed(1)}%</b>: cuidado con imprevistos.`);
  else items.push(`• Cuota ≈ <b>${pct.toFixed(1)}%</b>: alto esfuerzo. Reduce monto o aumenta plazo.`);

  if (meta.extraMensual > 0) items.push(`• Extra mensual: <b>${money(meta.extraMensual)}</b> reduce intereses.`);
  else items.push(`• Un extra mensual pequeño suele reducir el interés total.`);

  box.innerHTML = `<div class="muted">${items.map(x => `<div>${x}</div>`).join("")}</div>`;
}

function renderRules(meta, cuotaEst) {
  const { rules, props, pct, lim, hp } = buildRules(meta, cuotaEst);

  const lines = [];
  lines.push(`<div><b>Proposiciones (verdadero/falso):</b></div>`);
  lines.push(`<div class="muted">P: cuota > 40% ingreso → <b>${props.P ? "V" : "F"}</b></div>`);
  lines.push(`<div class="muted">Q: score bajo → <b>${props.Q ? "V" : "F"}</b></div>`);
  lines.push(`<div class="muted">R: historial riesgoso → <b>${props.R ? "V" : "F"}</b></div>`);
  lines.push(`<div class="muted">S: capital > límite → <b>${props.S ? "V" : "F"}</b> (límite ${money(lim)})</div>`);
  lines.push(`<hr style="border:0;border-top:1px solid rgba(221,230,243,1);margin:10px 0">`);

  lines.push(`<div><b>Reglas evaluadas:</b></div>`);
  for (const r of rules) {
    lines.push(`<div class="muted">• <b>${r.name}</b> → ${r.when ? "✅ Se activa" : "—"}</div>`);
    if (r.when) lines.push(`<div class="muted" style="margin-left:12px">↳ ${r.explain}</div>`);
  }

  lines.push(`<hr style="border:0;border-top:1px solid rgba(221,230,243,1);margin:10px 0">`);
  lines.push(`<div class="muted">Esfuerzo: ${pct == null ? "—" : pct.toFixed(2) + "%"} | Penalización historial: ${hp.toFixed(2)}</div>`);

  $("rulesBox").innerHTML = lines.join("");
}

// ------------------------------
// Big-O / complejidad
// ------------------------------
function renderBigO(meta) {
  const n = state.tabla.length;
  const modo = meta.modoGrafo;

  const lineal = `Generar tabla (n meses): O(n). Aquí n=${n}.`;
  const grafoLineal = `Grafo lineal (n nodos, n-1 aristas): O(n).`;
  const tree = `Árbol ramificado (profundidad d): O(2^d). Por eso limitamos d para que sea visual y no explote.`;

  const nodes = modo === "arbol_lineal" ? n : "(ramificado)";
  const events = state.events.length;

  $("bigOBox").innerHTML = `
    <div><b>Complejidad del simulador</b></div>
    <div class="muted" style="margin-top:8px">
      <div>• ${lineal}</div>
      <div>• ${grafoLineal}</div>
      <div>• ${tree}</div>
      <hr style="border:0;border-top:1px solid rgba(221,230,243,1);margin:10px 0">
      <div><b>Conteos reales de tu simulación:</b></div>
      <div>• Meses simulados (n): <b>${n}</b></div>
      <div>• Eventos discretos activos: <b>${events}</b></div>
      <div>• Modo grafo: <b>${modo}</b></div>
      <div>• Nodos (aprox): <b>${nodes}</b></div>
      <div style="margin-top:8px">
        <b>Conexión con discretas:</b> la eficiencia importa cuando n es grande (hipotecarios).
      </div>
    </div>
  `;
}

// ------------------------------
// Estados (render)
// ------------------------------
function renderStates(states) {
  const tb = $("stateBody");
  tb.innerHTML = "";
  for (const s of states) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="text-align:center">${s.k}</td>
      <td style="text-align:left; font-weight:900">${niceState(s.estado)}</td>
      <td style="text-align:left">${s.cond}</td>
    `;
    tb.appendChild(tr);
  }

  const last = states[states.length - 1];
  $("stateBadge").textContent = last ? `Estado actual: ${niceState(last.estado)}` : "—";
  $("stateExplain").textContent = last
    ? "La transición de estados depende de condiciones discretas (pago suficiente, parcial, no pago, refinanciación, saldo 0)."
    : "Genera una simulación para ver el estado por mes.";
}

// ------------------------------
// Árbol / Grafo
// ------------------------------
function buildLinearGraph(tabla) {
  const nodes = tabla.map(r => ({
    id: r.k,
    label: `Mes ${r.k}\nS=${Math.round(r.Sk)}\nPago=${Math.round(r.pagoTotal)}`
  }));
  const edges = tabla
    .filter(r => r.k < tabla.length)
    .map(r => ({ from: r.k, to: r.k + 1, arrows: "to", label: "recurrencia" }));
  return { nodes, edges };
}

// Árbol ramificado: muestra 3 scores x (con/sin extra) por profundidad limitada
function ramifiedTree(meta) {
  const capital = meta.capital;
  const baseTasa = meta.tasa;
  const extra = meta.extraMensual;

  const tAlto  = Math.max(0.01, baseTasa - 2.0);
  const tMedio = baseTasa;
  const tBajo  = baseTasa + 3.5;

  const scoreNodes = [
    { key: "alto",  tasa: tAlto,  label: `Score ALTO\nTasa≈${tAlto.toFixed(1)}%` },
    { key: "medio", tasa: tMedio, label: `Score MEDIO\nTasa≈${tMedio.toFixed(1)}%` },
    { key: "bajo",  tasa: tBajo,  label: `Score BAJO\nTasa≈${tBajo.toFixed(1)}%` },
  ];

  const maxDepth = 5;
  const nodes = [];
  const edges = [];
  let id = 1;

  const rootId = id++;
  nodes.push({ id: rootId, label: `Inicio\nS=${Math.round(capital)}` });

  const first = [];
  for (const s of scoreNodes) {
    const nid = id++;
    nodes.push({ id: nid, label: s.label });
    edges.push({ from: rootId, to: nid, arrows: "to", label: "escenario" });
    first.push({ id: nid, tasa: s.tasa, S: capital, key: s.key });
  }

  function oneStep(S, tasaAnual, extraLocal) {
    const i = tasaAnual / 100 / 12;
    const R = cuotaFrances(S, tasaAnual, 24); // aproximación visual
    const Ik = S * i;
    const pago = R + extraLocal;
    const balanceAfter = S + Ik - pago;
    return Math.max(0, balanceAfter);
  }

  for (const start of first) {
    let frontier = [{ ...start }];
    for (let d = 1; d <= maxDepth; d++) {
      const next = [];
      for (const cur of frontier) {
        const opts = [
          { tag: "sin extra", ex: 0 },
          { tag: "con extra", ex: extra }
        ];
        for (const op of opts) {
          const Snext = oneStep(cur.S, cur.tasa, op.ex);
          const nid = id++;
          nodes.push({ id: nid, label: `Mes ${d}\nS=${Math.round(Snext)}` });
          edges.push({ from: cur.id, to: nid, arrows: "to", label: op.tag });
          next.push({ id: nid, tasa: cur.tasa, S: Snext });
        }
      }
      frontier = next;
    }
  }

  return { nodes, edges };
}

function renderGraph(nodes, edges, meta) {
  const container = $("graph");
  const data = { nodes: new vis.DataSet(nodes), edges: new vis.DataSet(edges) };

  const options = {
    layout: {
      hierarchical: {
        enabled: true,
        direction: "UD",
        sortMethod: "directed",
        nodeSpacing: 210,
        levelSeparation: 140
      }
    },
    physics: false,
    interaction: { hover: true, navigationButtons: true, keyboard: true },
    nodes: {
      shape: "box",
      margin: 10,
      font: { size: 14, face: "arial", color: "#0f1b2d" },
      color: {
        background: "rgba(245,248,255,1)",
        border: "rgba(221,230,243,1)",
        highlight: { background: "rgba(34,195,166,.18)", border: "rgba(34,195,166,.85)" }
      }
    },
    edges: {
      smooth: { type: "cubicBezier" },
      font: { size: 12, color: "rgba(15,27,45,.75)" },
      color: { color: "rgba(15,27,45,.30)", highlight: "rgba(75,134,255,.9)" },
      arrows: { to: { enabled: true, scaleFactor: 0.8 } }
    }
  };

  state.network = new vis.Network(container, data, options);

  state.network.on("click", (params) => {
    if (!params.nodes.length) return;
    const id = params.nodes[0];

    if (meta.modoGrafo === "arbol_lineal") {
      const fila = state.tabla.find(x => x.k === id);
      if (fila) {
        explicarNodo(fila);
        renderPaso(id - 1);
      }
      return;
    }

    $("nodeExplain").innerHTML = `
      <div><b>🌿 Árbol de escenarios</b></div>
      <div class="muted" style="margin-top:8px">
        Este nodo representa una ruta “qué pasaría si…” (score mejor/peor y extra).
        <br><br>
        Para el paso a paso exacto (nodo por mes), usa el modo <b>Árbol lineal</b>.
      </div>
    `;
  });
}

function explicarNodo(r) {
  const extraTxt = r.evento ? ` (evento: ${r.evento})` : "";
  $("nodeExplain").innerHTML = `
    <div><b>🌳 Nodo mes k=${r.k}</b></div>
    <div class="muted" style="margin-top:8px">
      <div><b>Saldo inicial S<sub>k</sub>:</b> ${money(r.Sk)}</div>
      <div><b>Interés I<sub>k</sub>:</b> ${money(r.Ik)}</div>
      <div><b>Pago:</b> ${money(r.pagoTotal)}${extraTxt}</div>
      <div><b>Saldo final S<sub>k+1</sub>:</b> ${money(r.Sk1)}</div>
      <hr style="border:0;border-top:1px solid rgba(221,230,243,1);margin:10px 0">
      <div><b>Transición:</b> aplicar recurrencia (flecha) para pasar al siguiente estado.</div>
    </div>
  `;
}

// ------------------------------
// Escenarios (comparación)
// ------------------------------
function buildScenarios(metaBase) {
  const meta = { ...metaBase };
  const baseEvents = state.events || [];

  // Conservador: extra=0
  const m1 = { ...meta, extraMensual: 0 };
  const s1 = simulateLoan(m1, baseEvents);

  // Recomendado: extra usuario
  const m2 = { ...meta, extraMensual: Math.max(0, meta.extraMensual) };
  const s2 = simulateLoan(m2, baseEvents);

  // Agresivo: extra alto
  const m3 = { ...meta, extraMensual: Math.min(m2.extraMensual * 2.5 + 50, 0.6 * cuotaFrances(meta.capital, meta.tasa, meta.meses)) };
  const s3 = simulateLoan(m3, baseEvents);

  return [
    { name: "Conservador", extra: m1.extraMensual, sim: s1 },
    { name: "Recomendado", extra: m2.extraMensual, sim: s2 },
    { name: "Agresivo", extra: m3.extraMensual, sim: s3 },
  ];
}

function renderScenariosTable(scs) {
  const tb = $("scBody");
  tb.innerHTML = "";
  for (const s of scs) {
    const totals = totales(s.sim.tabla);
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="text-align:left; font-weight:900">${s.name}</td>
      <td>${money(s.extra)}</td>
      <td>${s.sim.tabla.length}</td>
      <td>${money(totals.interes)}</td>
      <td>${money(totals.pagado)}</td>
    `;
    tb.appendChild(tr);
  }
}

function renderScenarioExplain(scs) {
  const t0 = totales(scs[0].sim.tabla);
  const t1 = totales(scs[1].sim.tabla);
  const t2 = totales(scs[2].sim.tabla);

  $("scExplain").innerHTML = `
    <div class="muted">
      <div>• Ahorro vs Conservador:</div>
      <div>— Recomendado: <b>${money(t0.interes - t1.interes)}</b> menos interés</div>
      <div>— Agresivo: <b>${money(t0.interes - t2.interes)}</b> menos interés</div>
      <div style="margin-top:8px"><b>Discretas:</b> cada escenario es una ruta alternativa en un árbol de decisiones.</div>
    </div>
  `;
}

function bindScenarioButtons(scs) {
  $("btnSc1").onclick = () => { $("extra").value = 0; $("scPill").textContent = "Aplicado: Conservador"; };
  $("btnSc2").onclick = () => { $("extra").value = scs[1].extra.toFixed(2); $("scPill").textContent = "Aplicado: Recomendado"; };
  $("btnSc3").onclick = () => { $("extra").value = scs[2].extra.toFixed(2); $("scPill").textContent = "Aplicado: Agresivo"; };
}

// ------------------------------
// Eventos discretos UI
// ------------------------------
function renderEventList() {
  const box = $("eventList");
  if (!state.events.length) {
    box.textContent = "—";
    return;
  }
  box.innerHTML = "";
  const sorted = [...state.events].sort((a,b) => a.k - b.k);

  for (const ev of sorted) {
    const div = document.createElement("div");
    div.className = "eventItem";
    div.innerHTML = `
      <div>
        <b>Mes ${ev.k}: ${evLabel(ev)}</b>
        <div class="muted">${evDetail(ev)}</div>
      </div>
      <button class="btn small" data-del="${ev.id}">Quitar</button>
    `;
    box.appendChild(div);
  }

  box.querySelectorAll("button[data-del]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-del");
      state.events = state.events.filter(e => e.id !== id);
      renderEventList();
    });
  });
}

function evLabel(ev) {
  switch(ev.type) {
    case "pago_parcial": return "Pago parcial";
    case "no_pago": return "No pago";
    case "extra_unico": return "Extra único";
    case "cambio_tasa": return "Cambio de tasa";
    case "refinanciar": return "Refinanciación";
    default: return ev.type;
  }
}
function evDetail(ev) {
  if (ev.type === "pago_parcial") return `Se paga ${ev.value}% del pago del mes`;
  if (ev.type === "no_pago") return `Se paga 0 ese mes (puede subir la deuda)`;
  if (ev.type === "extra_unico") return `Se añade ${money(ev.value)} al pago del mes`;
  if (ev.type === "cambio_tasa") return `Nueva tasa anual: ${Number(ev.value).toFixed(2)}%`;
  if (ev.type === "refinanciar") return `Nueva tasa: ${Number(ev.value).toFixed(2)}% y nuevo plazo: ${Number(ev.value2)} meses`;
  return "";
}

function updateEventInputs() {
  const type = $("evTipo").value;
  $("evVal2Wrap").classList.toggle("hidden", type !== "refinanciar");

  if (type === "pago_parcial") {
    $("evValor").value = 50;
    $("evHint").textContent = "Porcentaje del pago del mes (0–100).";
  } else if (type === "no_pago") {
    $("evValor").value = 0;
    $("evHint").textContent = "No requiere valor (se ignora).";
  } else if (type === "extra_unico") {
    $("evValor").value = 200;
    $("evHint").textContent = "Monto adicional puntual (USD).";
  } else if (type === "cambio_tasa") {
    $("evValor").value = Number($("tasa").value || 15);
    $("evHint").textContent = "Nueva tasa anual desde ese mes.";
  } else if (type === "refinanciar") {
    $("evValor").value = Number($("tasa").value || 15);
    $("evValor2").value = Math.max(6, Number($("meses").value || 24));
    $("evHint").textContent = "Valor 1: nueva tasa anual. Valor 2: nuevo plazo (meses) desde ese mes.";
  }
}
$("evTipo").addEventListener("change", updateEventInputs);
updateEventInputs();

$("btnAplicarEvento").addEventListener("click", () => {
  if (!state.lastMeta) {
    $("evExplain").textContent = "Primero genera una simulación.";
    return;
  }

  const k = Math.max(1, Math.round(Number($("evMes").value || 1)));
  const type = $("evTipo").value;

  const ev = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
    k,
    type,
    value: Number($("evValor").value || 0),
    value2: Number($("evValor2").value || 0)
  };

  state.events.push(ev);
  renderEventList();

  $("evExplain").innerHTML = `
    <div><b>Evento agregado:</b> Mes ${k} — ${evLabel(ev)}</div>
    <div class="muted" style="margin-top:6px">${evDetail(ev)}</div>
    <div class="muted" style="margin-top:10px"><b>Ahora recalculé el préstamo aplicando eventos.</b></div>
  `;

  // recalcular con eventos
  runSimulationFromUI(true);
});

$("btnLimpiarEventos").addEventListener("click", () => {
  state.events = [];
  renderEventList();
  if (state.lastMeta) runSimulationFromUI(true);
});

// ------------------------------
// Export Excel (2 hojas)
// ------------------------------
function exportXLSX(tabla, meta) {
  if (typeof XLSX === "undefined") {
    alert("No se cargó XLSX. Revisa el script de SheetJS en index.html.");
    return;
  }

  const totals = totales(tabla);
  const lim = maxCapitalAllowed(meta);

  const info = [
    ["REPORTE - Simulación de Préstamo Bancario (Educativo)"],
    ["Generado", new Date().toLocaleString("es-EC")],
    ["Tipo de préstamo", meta.tipo],
    ["Score (simulado)", meta.score],
    ["Historial simulado", `atrasos=${meta.hist.atrasos?"sí":"no"}, deudas=${meta.hist.deudas?"sí":"no"}, corto=${meta.hist.corto?"sí":"no"}`],
    ["Capital", Number(meta.capital.toFixed(2))],
    ["Tasa anual (%)", Number(meta.tasa.toFixed(2))],
    ["Plazo (meses)", meta.meses],
    ["Ingreso mensual", meta.ingreso ? Number(meta.ingreso.toFixed(2)) : ""],
    ["Extra mensual", meta.extraMensual ? Number(meta.extraMensual.toFixed(2)) : ""],
    ["Eventos activos", state.events.length],
    ["Límite de monto (simulado)", Number(lim.toFixed(2))],
    [""],
    ["Resumen"],
    ["Interés total", Number(totals.interes.toFixed(2))],
    ["Total pagado", Number(totals.pagado.toFixed(2))],
    ["Meses reales", tabla.length],
    [""],
  ];

  const header = [["k","Estado","Saldo Sk","Interés Ik","Amortización Ak","Pago","Saldo Sk+1","Evento"]];
  const rows = tabla.map(r => ([
    r.k,
    niceState(state.states.find(s => s.k === r.k)?.estado || ""),
    Number(r.Sk.toFixed(2)),
    Number(r.Ik.toFixed(2)),
    Number(r.Ak.toFixed(2)),
    Number(r.pagoTotal.toFixed(2)),
    Number(r.Sk1.toFixed(2)),
    r.evento || ""
  ]));

  const ws1 = XLSX.utils.aoa_to_sheet([...info, ...header, ...rows]);
  ws1["!cols"] = [
    { wch: 6 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 26 }
  ];

  const cuotaEst = cuotaFrances(meta.capital, meta.tasa, meta.meses);
  const dec = decisionSimulada(meta, cuotaEst);

  const expl = [];
  expl.push(["EXPLICACIÓN - Matemáticas Discretas en un Préstamo"]);
  expl.push([""]);
  expl.push(["1) Sucesión"]);
  expl.push(["Saldo por mes:", "S1, S2, S3, ... (un valor por mes)."]);
  expl.push([""]);
  expl.push(["2) Recurrencia"]);
  expl.push(["Regla:", "S(k+1) = S(k)(1+i) − Pago_k"]);
  expl.push(["Interpretación:", "Se repite por meses (discreto). Eventos cambian i o Pago_k en un mes específico."]);
  expl.push([""]);
  expl.push(["3) Grafos y árboles"]);
  expl.push(["Nodo:", "Estado del préstamo en el mes k (saldo, interés, pago)."]);
  expl.push(["Arista:", "Aplicar la recurrencia para pasar a k+1."]);
  expl.push(["Árbol:", "Si hay decisiones (score, extra, atraso) aparecen ramas."]);
  expl.push([""]);
  expl.push(["4) Lógica proposicional (reglas)"]);
  expl.push(["Ejemplo:", "(score bajo ∧ historial riesgoso) ⇒ no recomendado (simulado)."]);
  expl.push([""]);
  expl.push(["5) Máquina de estados"]);
  expl.push(["Estados:", "Al día → En riesgo → Atraso → Mora → Reestructurado → Cancelado"]);
  expl.push([""]);
  expl.push(["6) Big-O (complejidad)"]);
  expl.push(["Tabla:", "O(n) donde n = meses."]);
  expl.push(["Árbol ramificado:", "O(2^d) en profundidad d."]);
  expl.push([""]);
  expl.push(["Conclusión del caso (simulada)"]);
  expl.push(["Decisión simulada:", dec.label]);
  expl.push(["Motivo:", dec.reason]);
  expl.push(["Aviso:", "Simulación educativa. No es aprobación real ni consulta de buró."]);

  const ws2 = XLSX.utils.aoa_to_sheet(expl);
  ws2["!cols"] = [{ wch: 28 }, { wch: 80 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws1, "Amortización");
  XLSX.utils.book_append_sheet(wb, ws2, "Explicación Discretas");

  XLSX.writeFile(wb, "reporte_simulacion_prestamo.xlsx");
}

// ------------------------------
// Play controls
// ------------------------------
function play() {
  if (!state.tabla.length) return;

  const btn = $("btnPlay");
  if (state.playTimer) {
    clearInterval(state.playTimer);
    state.playTimer = null;
    btn.textContent = "▶ Reproducir";
    return;
  }

  btn.textContent = "⏸ Pausar";
  state.playTimer = setInterval(() => {
    renderPaso(state.stepIndex + 1);
    const r = state.tabla[state.stepIndex];
    if (r) explicarNodo(r);

    if (state.stepIndex >= state.tabla.length - 1) {
      clearInterval(state.playTimer);
      state.playTimer = null;
      btn.textContent = "▶ Reproducir";
    }
  }, 1300);
}

// ------------------------------
// Guardado local (localStorage)
// ------------------------------
const STORE_KEY = "prestamo_discretas_history_v1";

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}
function saveHistory(list) {
  localStorage.setItem(STORE_KEY, JSON.stringify(list));
}
function renderHistory() {
  const box = $("historyList");
  const hist = loadHistory();

  if (!hist.length) {
    box.textContent = "—";
    return;
  }

  box.innerHTML = "";
  for (const item of hist) {
    const div = document.createElement("div");
    div.className = "historyCard";
    div.innerHTML = `
      <div>
        <b>${item.title}</b>
        <div class="muted">${item.subtitle}</div>
        <div class="muted tiny">${item.when}</div>
      </div>
      <div class="historyActions">
        <button class="btn small" data-open="${item.id}">Abrir</button>
        <button class="btn small" data-del="${item.id}">Borrar</button>
      </div>
    `;
    box.appendChild(div);
  }

  box.querySelectorAll("button[data-open]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-open");
      const item = loadHistory().find(x => x.id === id);
      if (!item) return;
      applyMetaToUI(item.meta);
      state.events = item.events || [];
      renderEventList();
      runSimulationFromUI(true);
      goTab("resumen");
    });
  });

  box.querySelectorAll("button[data-del]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-del");
      const newHist = loadHistory().filter(x => x.id !== id);
      saveHistory(newHist);
      renderHistory();
    });
  });
}

function applyMetaToUI(meta) {
  $("tipo").value = meta.tipo;
  $("score").value = meta.score;
  $("h_atrasos").checked = meta.hist.atrasos;
  $("h_deudas").checked = meta.hist.deudas;
  $("h_corto").checked = meta.hist.corto;

  $("ingreso").value = meta.ingreso || 0;
  $("extra").value = meta.extraMensual || 0;
  $("capital").value = meta.capital || 10000;
  $("tasa").value = meta.tasa || 15;
  $("meses").value = meta.meses || 24;
  $("modoGrafo").value = meta.modoGrafo || "arbol_lineal";

  updateSuggestionPill();
}

$("btnGuardar").addEventListener("click", () => {
  if (!state.lastMeta || !state.tabla.length) {
    alert("Primero genera una simulación.");
    return;
  }
  const hist = loadHistory();
  const totals = totales(state.tabla);

  const id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random());
  const title = `${state.lastMeta.tipo.toUpperCase()} | score ${state.lastMeta.score} | ${money(state.lastMeta.capital)}`;
  const subtitle = `Tasa ${state.lastMeta.tasa.toFixed(2)}% • ${state.lastMeta.meses}m • Interés ${money(totals.interes)} • Eventos ${state.events.length}`;

  hist.unshift({
    id,
    when: new Date().toLocaleString("es-EC"),
    title,
    subtitle,
    meta: state.lastMeta,
    events: state.events
  });

  saveHistory(hist.slice(0, 25));
  renderHistory();
});

$("btnBorrarTodo").addEventListener("click", () => {
  localStorage.removeItem(STORE_KEY);
  renderHistory();
});

// ------------------------------
// Tour (guía rápida)
// ------------------------------
const tourSteps = [
  `1) Completa <b>tipo, score e historial</b>. Esto simula riesgo y explica por qué cambian las condiciones.`,
  `2) Ingresa <b>capital, tasa, plazo</b>. Estos valores alimentan la sucesión de saldos y la recurrencia.`,
  `3) En <b>Recurrencia</b> mira cómo se calcula S(k+1) desde S(k). Eso es discretas puro.`,
  `4) En <b>Árbol/Grafo</b> cada nodo es un mes (estado) y cada flecha es aplicar la recurrencia.`,
  `5) En <b>Eventos</b> simula atraso o refinanciación: es “discretas por eventos”. Mira también Big-O y Estados.`
];
let tourIdx = 0;

function openTour() {
  $("tourModal").classList.remove("hidden");
  renderTour();
}
function closeTour() {
  $("tourModal").classList.add("hidden");
}
function renderTour() {
  $("tourBody").innerHTML = `<div class="muted">${tourSteps[tourIdx]}</div>`;
  $("tourPill").textContent = `${tourIdx+1}/${tourSteps.length}`;
}
$("btnTour").addEventListener("click", openTour);
$("btnCloseTour").addEventListener("click", closeTour);
$("btnTourPrev").addEventListener("click", () => { tourIdx = (tourIdx - 1 + tourSteps.length) % tourSteps.length; renderTour(); });
$("btnTourNext").addEventListener("click", () => { tourIdx = (tourIdx + 1) % tourSteps.length; renderTour(); });
$("tourModal").addEventListener("click", (e) => { if (e.target.id === "tourModal") closeTour(); });

// ------------------------------
// Submit principal
// ------------------------------
function runSimulationFromUI(fromEvents = false) {
  const meta = readMetaFromUI();

  // límite por score/historial
  const lim = maxCapitalAllowed(meta);
  const auto = $("autoAjustar").checked;

  if (meta.capital > lim) {
    if (auto) {
      $("capital").value = lim.toFixed(2);
      meta.capital = lim;
    }
  }

  if (!(meta.capital > 0) || !(meta.meses > 0) || meta.tasa < 0) {
    alert("Revisa datos: capital y meses > 0; tasa no negativa.");
    return;
  }

  // Simulación por eventos (motor discreto)
  const sim = simulateLoan(meta, state.events);
  const tabla = sim.tabla;

  state.tabla = tabla;
  state.lastMeta = meta;

  // cuota estimada para aprobación (del tramo inicial)
  const cuotaEst = cuotaFrances(meta.capital, meta.tasa, meta.meses);

  // decisión simulada
  const dec = decisionSimulada(meta, cuotaEst);

  // KPIs
  const totals = totales(tabla);
  $("kpiCuota").textContent = money(cuotaEst);
  $("kpiInteres").textContent = money(totals.interes);
  $("kpiMesesReales").textContent = tabla.length;
  $("kpiLimite").textContent = money(lim);
  $("kpiDecision").textContent = dec.label;

  const pct = meta.ingreso > 0 ? (cuotaEst / meta.ingreso) * 100 : null;
  semaforo(pct);

  // recomendaciones + reglas + bigO
  recomendaciones(meta, cuotaEst);
  renderRules(meta, cuotaEst);

  // Estados
  state.states = computeStates(tabla);
  // poner estado en rows
  for (const r of tabla) {
    const st = state.states.find(s => s.k === r.k)?.estado || "";
    r.estado = st;
  }
  renderStates(state.states);

  // tabla + charts
  renderTabla(tabla, state.states);
  renderCharts(tabla);
  renderPaso(0);
  if (tabla[0]) explicarNodo(tabla[0]);

  // escenarios
  const scs = buildScenarios(meta);
  state.scenarios = scs;
  renderScenariosTable(scs);
  renderScenarioExplain(scs);
  bindScenarioButtons(scs);
  $("scPill").textContent = "Listo: compara y aplica un escenario";

  // grafo
  if (meta.modoGrafo === "arbol_lineal") {
    const g = buildLinearGraph(tabla);
    renderGraph(g.nodes, g.edges, meta);
  } else {
    const g = ramifiedTree(meta);
    renderGraph(g.nodes, g.edges, meta);
    $("nodeExplain").innerHTML = `
      <div><b>🌿 Árbol ramificado</b></div>
      <div class="muted" style="margin-top:8px">
        Este árbol muestra escenarios de score y extra (rutas alternativas).
        Para explicación exacta mes a mes, usa “Árbol lineal”.
      </div>
    `;
  }

  // Big-O
  renderBigO(meta);

  // Eventos explicación si se recalculó desde eventos
  if (fromEvents) {
    // ok
  }

  // historial panel
  renderHistory();
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  runSimulationFromUI(false);
});

// ------------------------------
// Controles recurrencia
// ------------------------------
$("btnPrev").addEventListener("click", () => renderPaso(state.stepIndex - 1));
$("btnNext").addEventListener("click", () => renderPaso(state.stepIndex + 1));
$("btnPlay").addEventListener("click", play);

// ------------------------------
// Controles grafo
// ------------------------------
$("btnFocus").addEventListener("click", () => {
  if (!state.network) return;
  state.network.fit({ animation: true });
});
$("btnGoRec").addEventListener("click", () => goTab("recurrencia"));

// ------------------------------
// Export Excel
// ------------------------------
$("btnXLSX").addEventListener("click", () => {
  if (!state.lastMeta || !state.tabla.length) return alert("Primero genera la simulación.");
  exportXLSX(state.tabla, state.lastMeta);
});

// ------------------------------
// Demo
// ------------------------------
$("btnDemo").addEventListener("click", () => {
  $("tipo").value = "vehicular";
  $("score").value = "medio";
  $("h_atrasos").checked = false;
  $("h_deudas").checked = true;
  $("h_corto").checked = false;

  $("ingreso").value = 1000;
  $("extra").value = 60;
  $("capital").value = 15000;
  $("tasa").value = 16.5;
  $("meses").value = 48;
  $("modoGrafo").value = "arbol_lineal";

  state.events = [];
  renderEventList();
  updateSuggestionPill();
  runSimulationFromUI(false);
});

// ------------------------------
// Inicial
// ------------------------------
renderEventList();
renderHistory();
