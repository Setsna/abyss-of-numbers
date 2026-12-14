/* Lernlagune-Konto, Baukasten: Anmeldung mit dem Zugangscode und Abgleich mit Firebase.
   Entstanden aus dem Piloten Zahlenschwarm (js/cloud.js), Vorbild war js/cloud.js des Perlentauchers.
   Alle Plattformen nutzen dasselbe Firebase-Projekt und dieselben Konten.

   Ablauf:
   1. Das Kind gibt seinen Code ein oder scannt den Aufkleber (Adresse endet auf #c=CODE).
   2. Die Seite meldet es unsichtbar bei Firebase an: Benutzername <code>@<authDomain>, Passwort = Code.
   3. Nur Codes, die die Lehrkraft angelegt hat (kinder/<code>), kommen hinein. Von dort kommt der Vorname.
   4. Der Stand liegt unter <sammlung>/<code>. Er wird nie blind überschrieben, sondern mit dem Stand
      auf dem Gerät zusammengeführt (Funktion mische der Plattform).
   5. Geschrieben wird gebündelt, kurz nach der letzten Änderung, beim Verlassen der Seite und beim Abmelden.

   Ohne Netz oder wenn Firebase nicht geladen wurde: Ein Code, den dieses Gerät schon kennt, öffnet den Stand
   auf dem Gerät. Abgeglichen wird, sobald es wieder geht.

   Auf dem eigenen Rechner (localhost) spricht das Modul nie mit dem echten Firebase, nur mit der Attrappe.

   Aufruf:
     const cloud = LagunenKonto.cloud({
       firebase: { apiKey, authDomain, projectId, … },   // dieselben Angaben wie im Perlentaucher
       sammlung: 'xx_stand',                             // Kürzel der Plattform, siehe 02-Datenmodell.md
       speicher: S,                                      // LagunenKonto.speicher(…) oder etwas mit derselben Form
       mische: (basis, lokal, fern) => stand,
       neuanfang: (lokal, jetzt) => stand,               // leerer Stand nach dem Zurücksetzen durch die Lehrkraft
       brauchtAngaben: false,                            // true: Beim allerersten Anmelden fragt die Seite etwas ab
                                                         //       (z. B. die Klasse) und ruft dann cloud.anlegen(angaben)
       freigabe: 'xx'                                    // Schlüssel im Lehrerbereich (PLATTFORMEN in js/lehrer.js des
     });                                                 // Perlentauchers), z. B. 'kieselwaage'. Ohne: keine Freigabe-Prüfung.
   Diese Datei zeigt nichts an. Was das Kind sieht, macht die Plattform.

   Freigabe (seit 21.11.2026, Spec „Plattform-Freigabe“, Etappe 3): Nach der Code-Eingabe liest das Modul
   oeffentlich/plattformen. Steht dort für opt.freigabe ausdrücklich false, ist die Plattform für die Klasse zu:
   Das Kind wird wieder abgemeldet, sein Stand bleibt unberührt, das Ergebnis ist { ok: false, zu: true, grund }.
   Fehlt das Dokument oder der Eintrag, gibt es einen Fehler, dauert es zu lange oder ist kein Netz da: offen.
   Ein Kind mit testkind: true in kinder/<code> ist nie ausgesperrt. Ohne Netz auf dem Gerät weiterarbeiten
   geht weiter; geprüft wird beim nächsten Start mit Netz, nicht beim stillen Nachholen (wiederNetz).
   Das ist eine Sperre für Kinder im Browser, kein technischer Schutz.

   Sperre für ein einzelnes Kind (seit 14.12.2026): Steht opt.freigabe in der Liste plattformenZu in kinder/<code>,
   ist die Plattform für dieses Kind zu, auch für ein Testkind. Ergebnis und Text sind dieselben wie bei der Klasse.
   Das Gerät merkt sich die Sperre (Vermerk <schluessel>.k<kennung>.zu), damit sie auch ohne Netz gilt. Nur eine
   Antwort vom Server setzt oder löscht den Vermerk. Das stille Nachholen setzt ihn, wirft aber niemanden hinaus. */
(() => {
  'use strict';
  const LK = window.LagunenKonto = window.LagunenKonto || {};
  const A = LK.abgleich;

  /* Texte für das Kind. Eine Plattform kann einzelne über opt.texte ersetzen. */
  const TEXTE = {
    code: 'Dieser Code sieht nicht richtig aus. Schau noch einmal nach.',
    gesperrt: 'Dieser Code ist noch nicht freigeschaltet. Bitte sag deiner Lehrkraft Bescheid.',
    netz: 'Gerade gibt es kein Internet. Versuch es später noch einmal.',
    oft: 'Das waren zu viele Versuche. Warte kurz und versuch es dann noch einmal.',
    sonst: 'Die Anmeldung hat nicht geklappt. Bitte sag deiner Lehrkraft Bescheid.',
    unlesbar: 'Dein gespeicherter Stand konnte nicht gelesen werden. Bitte sag deiner Lehrkraft Bescheid.',
    zu: 'Bald offen! Deine Lehrkraft sagt dir, wann es hier losgeht.'   /* Plattform gesperrt (Ingo, 21.11.2026) */
  };

  /* Der Aufkleber führt auf die Seite mit #c=CODE am Ende, wie beim Perlentaucher.
     Gelesen wird nur der Teil hinter dem #: Der bleibt im Browser. Ein Code hinter einem ? ginge mit dem
     Seitenaufruf an den Server und wird deshalb nicht angenommen. */
  const ort = () => location.hash;
  LK.adresse = {
    code() { const m = /[#&]c=([A-Za-z0-9]{8})(?![A-Za-z0-9])/.exec(ort()); return m ? m[1].toUpperCase() : null; },
    spur: () => /[#&]c=/.test(ort()),
    /* Den Code aus der Adresszeile nehmen, damit er nicht im Verlauf oder auf einem Bildschirmfoto bleibt */
    saeubern() { try { if (/[#&]c=/.test(ort())) history.replaceState(null, '', location.pathname); } catch (e) { /* dann bleibt er stehen */ } }
  };

  LK.cloud = function (opt) {
    const S = opt.speicher;
    const TEXT = { ...TEXTE, ...(opt.texte || {}) };
    const KINDER = opt.sammlungKinder || 'kinder';
    const SCHREIB_PAUSE = () => opt.schreibPauseMs || 2500;   /* so lange nach der letzten Änderung warten */
    const NOCHMAL = () => opt.nochmalMs || 8000;              /* ohne Netz: bis zum nächsten Versuch */
    const LADE_WARTE = opt.ladeWarteMs || 8000;               /* höchstens so lange auf die Firebase-Skripte warten */
    const NAME_MAX = opt.nameMax || 20;
    const FREIGABE_WARTE = opt.freigabeWarteMs || 4000;       /* höchstens so lange auf die Freigabe warten, dann offen */

    let auth = null, db = null;
    let aktiv = false;            /* Firebase ist geladen und eingerichtet */
    let kind = null;              /* { code, name }: angemeldet und freigeschaltet */
    let bereit = false;           /* der Stand ist geöffnet, es darf geschrieben werden */
    let wartend = null;           /* { code, name }: angemeldet, aber die Angaben fehlen noch */
    let nachholen = null;         /* Code, der ohne Netz nur auf dem Gerät geöffnet wurde */
    let timer = null, laeuft = null;
    /* Zählt die Abmeldungen. Eine Anmeldung, die noch unterwegs ist, während das Kind „Abmelden“ tippt, merkt daran,
       dass ihre Antwort zu spät kommt. Sie darf das Kind dann nicht wieder anmelden und zeigt auch keinen Hinweis
       (Fehler bis 21.11.2026, gefunden im Zahlenschwarm). */
    let abmeldungen = 0;
    /* „Abmelden“ kam, bevor Firebase geladen war: der Code, dessen gemerkte Anmeldung bei Firebase noch zu beenden ist.
       Steht nur im Arbeitsspeicher der Seite, nie im Speicher des Geräts. */
    let abmeldenNachholen = null;
    /* Vermerk auf dem Gerät (seit 21.11.2026): „Abmelden“ kam in einem Seitenaufruf, in dem Firebase gar nicht geladen
       wurde. Die Anmeldung, die Firebase im Browser gemerkt hat, konnte dann niemand beenden. Der nächste Start mit
       Firebase holt das nach, auf jeder Plattform (alle liegen unter derselben Adresse und teilen sich Anmeldung und
       Vermerk). Der Vermerk enthält keinen Code und keinen Namen, nur „1“. */
    const VERMERK = 'lagunenkonto-abmelden-1';
    const vermerk = {
      steht() { try { return localStorage.getItem(VERMERK) === '1'; } catch (e) { return false; } },
      setzen() { try { localStorage.setItem(VERMERK, '1'); } catch (e) { /* dann bleibt es beim Stand vor dem 21.11.2026 */ } },
      loeschen() { try { localStorage.removeItem(VERMERK); } catch (e) { /* beim nächsten Start noch einmal */ } }
    };

    /* Vermerk auf dem Gerät: Die Lehrkraft hat die Plattform für dieses Kind gesperrt. Im Namen steht die Kennung,
       nicht der Code. Braucht S.schluesselFuer; ohne diese Funktion gilt die Sperre nur mit Netz. */
    const kindZu = {
      name: code => S.schluesselFuer ? `${S.schluesselFuer(code)}.zu` : null,
      steht(code) { try { const n = this.name(code); return !!n && localStorage.getItem(n) === '1'; } catch (e) { return false; } },
      merken(code, zu) {
        try { const n = this.name(code); if (n) zu ? localStorage.setItem(n, '1') : localStorage.removeItem(n); }
        catch (e) { /* dann gilt die Sperre nur mit Netz */ }
      }
    };

    const LOKAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const vorhanden = () => typeof firebase !== 'undefined' && !!opt.firebase.apiKey && (!LOKAL || !!window.ATTRAPPE);
    const mailVon = code => `${code.toLowerCase()}@${opt.firebase.authDomain}`;
    const idVon = code => code.toLowerCase();
    const NETZ_CODES = ['unavailable', 'deadline-exceeded', 'failed-precondition', 'aborted', 'auth/network-request-failed'];
    const istNetzFehler = e => !!e && NETZ_CODES.includes(e.code);

    /* Die Firebase-Skripte stehen in der Seite hinter den eigenen, damit die Seite nicht auf sie wartet. */
    let geladen = null;
    /* Wo die Anmeldung gerade steht (19.11.2026, Fehlersuche Schul-iPad): zeigt die Seite, wenn es zu lange dauert. */
    let schritt = 'start';
    function ladenAbwarten() {
      schritt = 'skripte';
      if (typeof firebase !== 'undefined' || document.readyState === 'complete') return Promise.resolve();
      if (!geladen) geladen = new Promise(ok => { window.addEventListener('load', ok, { once: true }); setTimeout(ok, LADE_WARTE); });
      return geladen;
    }

    /* ---------- Zustand des Abgleichs ---------- */
    /* ok: alles in der Datenbank · wartet: Schreiben unterwegs oder ohne Netz zurückgestellt ·
       lokal: ohne Anmeldung nur auf dem Gerät · fehler: die Datenbank hat abgelehnt */
    let zustand = { art: 'ok', meldung: null };
    const zuhoerer = [], neustartHoerer = [];
    const rufe = (liste, wert) => { for (const f of liste.slice()) { try { f(wert); } catch (e) { /* Anzeige darf den Abgleich nicht stören */ } } };
    function melden(art, meldung = null) {
      if (zustand.art === art && zustand.meldung === meldung) return;
      zustand = { art, meldung };
      rufe(zuhoerer, zustand);
    }
    function fehlerText(e) {
      const c = e && e.code;
      if (c === 'permission-denied') return 'Die Datenbank hat das Speichern abgelehnt.';
      if (c === 'resource-exhausted') return 'Die Datenbank ist für heute ausgelastet.';
      return 'Das Speichern in der Datenbank hat nicht geklappt.';
    }

    /* ---------- Start ---------- */
    let eingerichtet = false;
    function einrichten() {
      if (eingerichtet) return aktiv;
      eingerichtet = true;
      if (S.istVorschau || !vorhanden()) return false;
      try {
        firebase.initializeApp(opt.firebase);
        auth = firebase.auth();
        db = firebase.firestore();
        db.enablePersistence({ synchronizeTabs: true }).catch(() => {});
        aktiv = true;
      } catch (e) { aktiv = false; }
      return aktiv;
    }

    /* Stellt eine Anmeldung wieder her, die auf dem Gerät noch liegt.
       Ergebnis wie bei anmelden(), oder { ok: false } ohne Text, wenn niemand angemeldet ist. */
    function start() {
      const stand = abmeldungen;
      return ladenAbwarten().then(() => einrichten() ? gemerkteAnmeldung(stand) : { ok: false });
    }
    /* stand: Zahl der Abmeldungen, als diese Anmeldung begann. Ist sie inzwischen höher, hat das Kind „Abmelden“
       getippt: Dann wird niemand geöffnet, und die Anmeldung, die bei Firebase noch liegt, wird beendet. */
    function gemerkteAnmeldung(stand) {
      return new Promise(fertig => {
        let erledigt = false;
        auth.onAuthStateChanged(user => {
          if (erledigt) return;
          erledigt = true;
          const code = user && user.email ? LK.codePruefen(user.email.split('@')[0]) : null;
          if (stand !== abmeldungen) {
            if (code && code === abmeldenNachholen) auth.signOut().then(() => vermerk.loeschen(), () => {});
            abmeldenNachholen = null;
            fertig({ ok: false });
            return;
          }
          /* Vermerk aus einem früheren Seitenaufruf ohne Firebase: Wer bei Firebase noch angemeldet ist, wird jetzt
             abgemeldet. Erst danach geht es weiter, damit eine neue Code-Eingabe nicht in die Abmeldung gerät. */
          if (vermerk.steht()) {
            (user ? auth.signOut() : Promise.resolve()).then(() => vermerk.loeschen(), () => {}).then(() => fertig({ ok: false }));
            return;
          }
          if (!code) { fertig({ ok: false }); return; }
          nachAnmeldung(code, true, stand).then(fertig, e => fertig(stand !== abmeldungen ? { ok: false } : ohneNetz(code, e)));
        });
      });
    }

    /* ---------- Anmelden ---------- */
    /* Ergebnis: { ok: true, name, brauchtAngaben, ohneNetz, gespeichert } oder { ok: false, grund }
       oder { ok: false, zu: true, grund: TEXT.zu }, wenn die Lehrkraft die Plattform gesperrt hat.
       brauchtAngaben: Es gibt noch nirgends einen Stand, die Seite fragt etwas ab und ruft dann anlegen(). */
    function anmelden(roh) {
      const code = LK.codePruefen(roh);
      if (!code) return Promise.resolve({ ok: false, grund: TEXT.code });
      if (S.istVorschau) return Promise.resolve({ ok: false, grund: TEXT.sonst });
      const stand = abmeldungen;
      return ladenAbwarten().then(() => {
        if (!einrichten()) return stand !== abmeldungen ? { ok: false } : ohneNetz(code, null);
        /* „Abmelden“ kam, während auf Firebase gewartet wurde: nicht mehr anmelden, nur die Abmeldung nachholen */
        if (stand !== abmeldungen) return gemerkteAnmeldung(stand);
        return beiFirebaseAnmelden(code).then(() => nachAnmeldung(code, true, stand)).catch(e => stand !== abmeldungen ? { ok: false } : ohneNetz(code, e));
      });
    }
    function beiFirebaseAnmelden(code) {
      schritt = 'anmelden';
      const mail = mailVon(code);
      abmeldenNachholen = null;   /* eine neue Anmeldung ersetzt die, die bei Firebase noch liegt */
      return auth.signInWithEmailAndPassword(mail, code).catch(e => {
        /* Beim allerersten Anmelden gibt es das Konto noch nicht. */
        if (e && (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-credential')) return auth.createUserWithEmailAndPassword(mail, code);
        throw e;
      }).then(x => { vermerk.loeschen(); return x; });   /* geglückt: Die alte Anmeldung ist ersetzt, der Vermerk erledigt */
    }

    /* Wenn die Anmeldung scheitert: Liegt es am Netz und kennt das Gerät den Code, geht es auf dem Gerät weiter. */
    function ohneNetz(code, e) {
      if (e && auth && (e.kindText || !istNetzFehler(e))) auth.signOut().catch(() => {});
      const zu = () => {
        /* Hatte der Tab das Kind schon geöffnet: nur vergessen, wer angemeldet ist. Der Stand bleibt liegen. */
        if (S.code() === code) S.abmelden();
        bereit = false; kind = null; wartend = null; nachholen = null;
        return { ok: false, zu: true, grund: TEXT.zu };
      };
      if (e && e.zu) return zu();
      if (e && e.kindText) return { ok: false, grund: e.kindText };
      if (e && !istNetzFehler(e)) {
        const c = e.code;
        return { ok: false, grund: c === 'auth/too-many-requests' ? TEXT.oft : c === 'auth/wrong-password' || c === 'auth/email-already-in-use' ? TEXT.code : TEXT.sonst };
      }
      if (opt.freigabe && kindZu.steht(code)) {
        if (auth) auth.signOut().catch(() => {});
        return zu();
      }
      if (!S.vorhanden(code)) return { ok: false, grund: TEXT.netz };
      const r = S.oeffnen(code);
      if (!r.kind) return { ok: false, grund: TEXT.unlesbar };
      nachholen = aktiv ? code : null;
      melden('lokal');
      return { ok: true, name: r.kind.name, brauchtAngaben: false, ohneNetz: true, gespeichert: r.ok };
    }

    /* Ist die Plattform für die Klasse offen? true = offen. Nur ein ausdrückliches false sperrt.
       Gefragt wird beim Server, nicht im Zwischenspeicher des Geräts: Ein alter Stand soll nicht sperren. */
    function freigabeLesen() {
      if (!opt.freigabe) return Promise.resolve(true);
      let uhr = null;
      const frage = Promise.resolve()
        .then(() => db.collection('oeffentlich').doc('plattformen').get({ source: 'server' }))
        .then(snap => !(snap && snap.exists && (snap.data() || {})[opt.freigabe] === false), () => true);
      const genug = new Promise(ok => { uhr = setTimeout(() => ok(true), FREIGABE_WARTE); });
      return Promise.race([frage, genug]).then(offen => { clearTimeout(uhr); return offen; });
    }

    /* Nach der Anmeldung bei Firebase: Konto prüfen, Freigabe prüfen, Stand holen, auf dem Gerät öffnen.
       pruefen = false beim stillen Nachholen mit wieder Netz: Die Sperre gilt erst ab dem nächsten Start.
       stand: Zahl der Abmeldungen, als die Anmeldung begann. Nach jeder Antwort der Datenbank wird verglichen:
       Hat das Kind inzwischen „Abmelden“ getippt, endet die Anmeldung hier mit { ok: false } ohne Text. */
    function nachAnmeldung(code, pruefen = true, stand = abmeldungen) {
      const id = idVon(code);
      schritt = 'konto';
      const abgemeldet = () => stand !== abmeldungen;
      const freigabe = pruefen ? freigabeLesen() : Promise.resolve(true);   /* läuft neben dem Lesen von kinder */
      return db.collection(KINDER).doc(id).get().then(snap => {
        if (abgemeldet()) return { ok: false };
        schritt = 'stand';
        if (!snap.exists) return auth.signOut().catch(() => {}).then(() => { throw { kindText: TEXT.gesperrt }; });
        const konto = snap.data() || {};
        const name = String(konto.vorname || '').trim().slice(0, NAME_MAX) || 'Taucher';
        const schliessen = () => auth.signOut().catch(() => {}).then(() => { throw { kindText: TEXT.zu, zu: true }; });
        if (opt.freigabe) {
          let zu = Array.isArray(konto.plattformenZu) && konto.plattformenZu.includes(opt.freigabe);
          /* Aus dem Zwischenspeicher des Geräts kann die Antwort veraltet sein: Dann zählt auch der Vermerk. */
          if (snap.metadata && snap.metadata.fromCache) zu = zu || kindZu.steht(code);
          else kindZu.merken(code, zu);
          if (zu && pruefen) return schliessen();
        }
        return freigabe.then(offen => {
          if (abgemeldet()) return null;
          if (!offen && konto.testkind !== true) return schliessen();
          return db.collection(opt.sammlung).doc(id).get();
        }).then(st => {
          if (abgemeldet()) return { ok: false };
          schritt = 'oeffnen';
          const fern = st.exists ? st.data() : null;
          if (opt.brauchtAngaben && !fern && !S.vorhanden(code)) {
            wartend = { code, name };
            return { ok: true, name, brauchtAngaben: true, ohneNetz: false };
          }
          return oeffnen(code, { name }, fern);
        });
      });
    }

    function oeffnen(code, konto, fern) {
      const r = S.oeffnen(code, konto);
      if (!r.kind) throw { kindText: TEXT.unlesbar };
      kind = { code, name: konto.name };
      wartend = null; nachholen = null;
      bereit = true;
      /* Den fernen Stand sofort einrechnen. Ist er zurückgesetzt worden, erledigt das der Abgleich in schreiben(). */
      if (fern && !A.zurueckgesetzt(S.abgleichsBasis(), fern)) S.fernEinrechnen(fern);
      melden('ok');
      schreiben().catch(() => {});
      return { ok: true, name: konto.name, brauchtAngaben: false, ohneNetz: false, gespeichert: r.ok };
    }

    /* Die Angaben eines ganz neuen Kindes (z. B. { klasse: 3 }). Danach ist der Stand angelegt. */
    function anlegen(angaben) {
      if (!wartend) return { ok: false, grund: TEXT.sonst };
      try { return oeffnen(wartend.code, { ...angaben, name: wartend.name }, null); }
      catch (e) { return { ok: false, grund: (e && e.kindText) || TEXT.sonst }; }
    }

    /* ---------- Schreiben = Zusammenführen ---------- */
    function spaeter(ms = SCHREIB_PAUSE()) {
      if (!bereit) return;
      clearTimeout(timer);
      timer = setTimeout(() => { schreiben().catch(() => {}); }, ms);
    }

    /* Liest in einer Transaktion den fernen Stand, führt zusammen und schreibt nur, wenn sich etwas ändert. */
    function schreiben() {
      if (!bereit || !kind || S.code() !== kind.code) return Promise.resolve(false);
      clearTimeout(timer);
      if (laeuft) return laeuft.then(() => schreiben());
      const ref = db.collection(opt.sammlung).doc(idVon(kind.code));
      const vorher = S.schnappschuss();
      const basis = S.abgleichsBasis();
      const fuer = kind.code;
      let zusammen = null, neustart = false;
      melden('wartet');
      laeuft = db.runTransaction(t => t.get(ref).then(snap => {
        const fern = snap.exists ? snap.data() : null;
        const p = A.plan({ basis, lokal: vorher.stand, fern, jetzt: Date.now(), mische: opt.mische, neuanfang: opt.neuanfang });
        zusammen = p.stand; neustart = p.zurueckgesetzt;
        if (!fern || !A.gleich(zusammen, fern)) t.set(ref, zusammen);
      })).then(() => {
        laeuft = null;
        /* Inzwischen abgemeldet oder ein anderes Kind? Dann nichts mehr anfassen. */
        if (!bereit || !kind || kind.code !== fuer || S.code() !== fuer) return false;
        const nochmal = S.abgleichUebernehmen(zusammen, vorher, neustart);
        melden('ok');
        if (neustart) rufe(neustartHoerer);
        if (nochmal) spaeter();
        return true;
      }, e => {
        laeuft = null;
        if (istNetzFehler(e) || !e || !e.code) { spaeter(NOCHMAL()); return false; }   /* ohne Netz: später noch einmal */
        melden('fehler', fehlerText(e));
        return false;
      });
      return laeuft;
    }

    /* Wieder Netz: Wer nur auf dem Gerät geöffnet war, wird jetzt still angemeldet. */
    function wiederNetz() {
      if (bereit) { spaeter(500); return Promise.resolve(); }
      if (!nachholen || !aktiv) return Promise.resolve();
      const code = nachholen;
      if (S.code() !== code) { nachholen = null; return Promise.resolve(); }
      const stand = abmeldungen;
      return beiFirebaseAnmelden(code).then(() => { if (stand === abmeldungen && S.code() === code) return nachAnmeldung(code, false, stand); }).catch(() => { /* beim nächsten Mal wieder */ });
    }

    /* Schreibt vorher noch einmal. Der Stand bleibt auf dem Gerät liegen (für Zeiten ohne Netz).
       Jede Anmeldung, die jetzt noch unterwegs ist, wird verworfen (abmeldungen). */
    function abmelden() {
      clearTimeout(timer);
      abmeldungen++;
      const fertig = () => {
        const code = S.code();
        bereit = false; kind = null; wartend = null; nachholen = null;
        S.abmelden();
        melden('ok');
        /* Firebase ist noch nicht geladen: Die Anmeldung, die dort liegt, wird beendet, sobald es da ist.
           Kommt es in diesem Seitenaufruf gar nicht mehr, erledigt das der nächste Start über den Vermerk. */
        if (!auth) { abmeldenNachholen = code; if (!S.istVorschau) vermerk.setzen(); return undefined; }
        return auth.signOut().catch(() => {});
      };
      return (bereit ? schreiben().catch(() => {}) : Promise.resolve()).then(fertig);
    }

    S.beiAenderung(() => spaeter());
    window.addEventListener('pagehide', () => { schreiben().catch(() => {}); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') schreiben().catch(() => {}); });
    window.addEventListener('online', () => { wiederNetz(); });

    return {
      TEXT, start, anmelden, anlegen, abmelden, schreiben, wiederNetz,
      aktiv: () => aktiv,
      schritt: () => schritt,
      angemeldet: () => bereit,
      kind: () => kind,
      zustand: () => zustand,
      beiZustand(f) { if (!zuhoerer.includes(f)) zuhoerer.push(f); f(zustand); },
      /* f wird gerufen, wenn die Lehrkraft den Stand zurückgesetzt hat und das Gerät leer anfängt */
      beiNeustart(f) { if (!neustartHoerer.includes(f)) neustartHoerer.push(f); }
    };
  };
})();
