/**
 * Komis LUKAR · NACAR – pobieranie faktur sprzedaży do arkusza Komis_baza.
 *
 * Co robi:
 *  - co godzinę pobiera z Fakturowo.pl listę wystawionych dokumentów,
 *  - dla nowych dokumentów pobiera nazwy pozycji i szuka w nich numeru rejestracyjnego lub VIN auta,
 *  - zapisuje do zakładki „Faktury”: numer, daty, kwotę brutto, nazwy pozycji i dopasowane auto.
 *  - NIE zapisuje danych kupującego (nazwy, adresu, NIP).
 *  - NIE zmienia zakładki „Auta” – sprzedaż zatwierdzacie w aplikacji.
 *
 * Klucz API trzymany jest w Ustawieniach projektu → Właściwości skryptu (nie w arkuszu i nie w kodzie):
 *  FAKTUROWO_API_ID   – klucz API z Fakturowo (Konto → Parametry API)          [wymagane]
 *  FAKTUROWO_URL      – adres API z tej samej strony (domyślnie https://www.fakturowo.pl/api)
 *  FAKTURY_OD         – od jakiej daty sprzedaży brać faktury, np. 2026-11-01   (domyślnie 2026-11-01)
 *  FAKTUROWO_FIRMA    – nazwa firmy dla tego konta (domyślnie LUKAR)
 *
 * Pierwsze uruchomienie: wybierz funkcję „ustaw” i kliknij Uruchom (Google poprosi o zgodę).
 */

var SHEET_FAKTURY = 'Faktury';
var SHEET_AUTA = 'Auta';
var MAX_PAGES = 30;            // 30 × 100 dokumentów – zabezpieczenie przed pętlą
var MAX_DETAILS_PER_RUN = 60;  // ile nowych dokumentów sprawdzić w jednym przebiegu

/** Menu w arkuszu. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Komis')
    .addItem('Pobierz faktury teraz', 'pobierzFaktury')
    .addItem('Sprawdź połączenie z Fakturowo', 'testFakturowo')
    .addToUi();
}

/** Jednorazowo: zakładka, wyzwalacz co godzinę i pierwsze pobranie. */
function ustaw() {
  arkuszFaktur_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'pobierzFaktury') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('pobierzFaktury').timeBased().everyHours(1).create();
  pobierzFaktury();
}

/** Sprawdza klucz: pobiera pierwszą stronę listy i pokazuje, ile jest dokumentów. */
function testFakturowo() {
  var r = fakturowo_({ api_zadanie: '3', p: '1' });
  var msg = 'Połączenie działa. Stron dokumentów: ' + r.pages + ', na pierwszej stronie: ' + r.rows.length + '.';
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { /* uruchomione bez okna */ }
}

/** Główna funkcja (wyzwalacz co godzinę). */
function pobierzFaktury() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    var props = PropertiesService.getScriptProperties();
    var od = props.getProperty('FAKTURY_OD') || '2026-11-01';
    var firma = props.getProperty('FAKTUROWO_FIRMA') || 'LUKAR';
    var sh = arkuszFaktur_();

    // ID już zapisanych dokumentów (żeby nie dublować).
    var have = {};
    var last = sh.getLastRow();
    if (last > 1) {
      sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) {
        if (r[0] === 'Fakturowo') have[String(r[1])] = true;
      });
    }

    // 1. Lista dokumentów (strona po stronie).
    var nowe = [];
    var first = fakturowo_({ api_zadanie: '3', p: '1' });
    var pages = Math.min(first.pages || 1, MAX_PAGES);
    var all = first.rows.slice();
    for (var p = 2; p <= pages; p++) all = all.concat(fakturowo_({ api_zadanie: '3', p: String(p) }).rows);
    all.forEach(function (f) {
      var d = dok_(f);
      if (!d.id || have[d.id]) return;
      var data = d.dataS || d.dataW;
      if (data && data < od) return;
      nowe.push(d);
    });

    // 2. Pozycje nowych dokumentów + dopasowanie do aut.
    var auta = auta_();
    var out = [];
    nowe.slice(0, MAX_DETAILS_PER_RUN).forEach(function (d) {
      var poz = pozycje_(d.id);
      var nazwy = poz.join(' | ');
      var auto = dopasuj_(nazwy, auta);
      out.push([
        'Fakturowo', d.id, d.numer, dataCell_(d.dataW), dataCell_(d.dataS), d.brutto,
        nazwy.slice(0, 500), auto || '', auto ? 'propozycja' : 'brak dopasowania', new Date(), d.rodzaj, firma
      ]);
    });
    if (out.length) sh.getRange(sh.getLastRow() + 1, 1, out.length, out[0].length).setValues(out);
    Logger.log('Nowe dokumenty: ' + nowe.length + ', zapisane: ' + out.length);
  } finally {
    lock.releaseLock();
  }
}

/* ---------- pomocnicze ---------- */

function arkuszFaktur_() {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(SHEET_FAKTURY);
  if (!sh) {
    sh = ss.insertSheet(SHEET_FAKTURY);
    sh.appendRow(['Źródło', 'ID w programie', 'Numer faktury', 'Data wystawienia', 'Data sprzedaży', 'Kwota brutto',
      'Pozycje (nazwy)', 'Dopasowane auto', 'Status (propozycja / zatwierdzone / pominięte / brak dopasowania)', 'Pobrano',
      'Rodzaj dokumentu (kod)', 'Firma']);
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Wywołanie API Fakturowo. Odpowiedź: 1. linia 1/0, 2. linia liczba stron (lub opis błędu), dalej wiersze z polami po „;”. */
function fakturowo_(params) {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('FAKTUROWO_API_ID');
  if (!key) throw new Error('Brak klucza: dodaj właściwość skryptu FAKTUROWO_API_ID (Ustawienia projektu → Właściwości skryptu).');
  var url = props.getProperty('FAKTUROWO_URL') || 'https://www.fakturowo.pl/api';
  params.api_id = key;
  var res = UrlFetchApp.fetch(url, { method: 'post', payload: params, muteHttpExceptions: true });
  var text = res.getContentText('UTF-8');
  if (text.indexOf('�') >= 0) text = res.getContentText('windows-1250');
  var lines = text.split(/\r?\n/);
  if (String(lines[0]).trim() !== '1') throw new Error('Fakturowo odpowiada błędem: ' + (lines[1] || text).slice(0, 300));
  var rows = lines.slice(2).filter(function (l) { return l.trim() !== ''; }).map(function (l) { return l.split(';'); });
  return { pages: parseInt(lines[1], 10) || 1, rows: rows };
}

/** Pola dokumentu (bez danych kupującego). */
function dok_(f) {
  return {
    id: String(f[0] || '').trim(),
    rodzaj: String(f[1] || '').trim(),
    numer: String(f[2] || '').trim(),
    dataW: String(f[3] || '').trim().slice(0, 10),
    dataS: String(f[4] || '').trim().slice(0, 10),
    brutto: kwota_(f[8])
  };
}

/** Nazwy pozycji dokumentu (api_zadanie=3 z api_numer zwraca wiersz dokumentu i jego pozycje). */
function pozycje_(id) {
  var r = fakturowo_({ api_zadanie: '3', api_numer: id, p: '1' });
  return r.rows.filter(function (x) { return String(x[0]).trim() !== id; })
    .map(function (x) { return String(x[0] || '').trim(); })
    .filter(function (n) { return n; });
}

function kwota_(s) {
  var v = parseFloat(String(s || '').replace(/\s/g, '').replace(',', '.'));
  return isNaN(v) ? '' : Math.round(v * 100) / 100;
}

function dataCell_(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : (s || '');
}

/** Tablice i VIN-y z zakładki Auta. */
function auta_() {
  var sh = SpreadsheetApp.getActive().getSheetByName(SHEET_AUTA);
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, 7).getValues().map(function (r) {
    return { plate: norm_(r[0]), vin: norm_(r[3]), status: String(r[6]) };
  }).filter(function (a) { return a.plate; });
}

function norm_(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

/** Szuka VIN (pewniejszy), potem numeru rejestracyjnego. Zwraca tablicę auta albo ''. */
function dopasuj_(tekst, auta) {
  var t = norm_(tekst);
  if (!t) return '';
  for (var i = 0; i < auta.length; i++) if (auta[i].vin.length >= 11 && t.indexOf(auta[i].vin) >= 0) return auta[i].plate;
  for (var j = 0; j < auta.length; j++) if (auta[j].plate.length >= 5 && t.indexOf(auta[j].plate) >= 0) return auta[j].plate;
  return '';
}
