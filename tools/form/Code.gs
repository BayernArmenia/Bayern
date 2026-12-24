/**
 * BAYERN — приём заявок с сайта.
 * Кладёт заявку строкой в Google Таблицу и присылает письмо на почту.
 * Что куда вставлять — в FORM.md (в корне проекта).
 *
 * Защита от ботов и спама — четыре рубежа, по порядку:
 *   1. Turnstile  — проверка «ты человек» на стороне Cloudflare (главный рубеж).
 *   2. Ловушка    — скрытое поле, которое видят только боты.
 *   3. Секундомер — человек не заполняет форму быстрее трёх секунд.
 *   4. Лимиты     — повторы с одного номера и защита суточной квоты писем Gmail.
 * Плюс подозрительные заявки помечаются флагом, но не теряются.
 */

// Куда присылать письмо о новой заявке. Несколько адресов — через запятую.
const NOTIFY_EMAIL = 'info@bayern.am';

// Название листа в таблице (создастся сам).
const SHEET_NAME = 'Заявки';

// Домены, с которых принимаются заявки. Turnstile сообщает, откуда пришёл человек,
// и заявка с чужого сайта отбрасывается.
const ALLOWED_HOSTS = ['bayern.am', 'www.bayern.am', 'bayernarmenia.github.io'];

// Сколько писем в час максимум. Сверх лимита заявки всё равно попадают в таблицу,
// но почта не забивается: у Gmail жёсткий потолок в 100 писем в сутки.
const MAX_MAILS_PER_HOUR = 12;

// Один и тот же телефон принимается не чаще, чем раз в столько секунд.
const REPEAT_WINDOW_SEC = 600;

// Быстрее этого форму заполняет только робот (миллисекунды).
const MIN_FILL_MS = 3000;

const HEADERS = ['Дата', 'Тип', 'Имя', 'Компания', 'Телефон', 'Email', 'Бренд', 'Направление', 'Сообщение', 'Язык', 'Страница', 'Флаг'];
const TYPES = { client: 'Клиент', partner: 'Подрядчик / партнёр' };
const DIRECTIONS = { subcontract: 'Субподряд на объектах', dealer: 'Дилерство / партнёрство', other: 'Другое' };

// Предельные длины полей. Всё, что длиннее, — не человек.
const LIMITS = { name: 100, company: 150, phone: 32, email: 150, brand: 60, message: 2000, page: 300 };

/** Сайт присылает заявку сюда. Вручную эту функцию запускать не нужно — для проверки есть testZayavka. */
function doPost(e) {
  try {
    if (!e || !e.postData) {
      console.log('Эту функцию вызывает сайт. Для проверки выберите в списке сверху функцию testZayavka и нажмите «Выполнить».');
      return json_({ ok: false, error: 'нет данных заявки' });
    }

    let d;
    try { d = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'битые данные' }); }
    if (!d || typeof d !== 'object') return json_({ ok: false, error: 'битые данные' });

    // Рубеж 2. Ловушка для ботов: поле скрыто от людей, заполнить его может только робот.
    // Отвечаем «ок», чтобы бот не понял, что его отсеяли, и не стал подбирать обход.
    if (d.website) { console.log('Бот: заполнена ловушка'); return json_({ ok: true }); }

    // Рубеж 3. Секундомер.
    const filledIn = Number(d.t);
    if (isFinite(filledIn) && filledIn >= 0 && filledIn < MIN_FILL_MS) {
      console.log('Бот: форма заполнена за ' + filledIn + ' мс');
      return json_({ ok: true });
    }

    // Рубеж 1. Turnstile.
    const human = turnstileCheck_(d['cf-turnstile-response']);
    if (!human.ok) {
      console.log('Не пройдена проверка Turnstile: ' + human.why);
      return json_({ ok: false, error: 'проверка не пройдена' });
    }

    // Обязательные поля и разумные длины.
    const bad = validate_(d);
    if (bad) { console.log('Отклонено: ' + bad); return json_({ ok: false, error: 'заявка не принята' }); }

    // Рубеж 4. Повтор с того же номера.
    if (isRepeat_(d.phone)) {
      console.log('Повтор с номера ' + d.phone + ' — заявка не дублируется');
      return json_({ ok: true });
    }

    const when = new Date();
    const flags = spamFlags_(d);
    const sheet = sheet_();
    sheet.appendRow([
      when,
      TYPES[d.type] || d.type || '',
      d.name || '', d.company || '', d.phone || '', d.email || '',
      d.brand || '', DIRECTIONS[d.direction] || d.direction || '',
      d.message || '', String(d.lang || '').toUpperCase(), d.page || '',
      flags.join('; ')
    ]);

    // Защита суточной квоты писем: сверх лимита заявки копятся в таблице молча.
    const perHour = countThisHour_();
    if (perHour <= MAX_MAILS_PER_HOUR) {
      sendMail_(d, when, sheet, flags);
    } else if (perHour === MAX_MAILS_PER_HOUR + 1) {
      sendFloodAlert_(sheet);
    }

    return json_({ ok: true });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: String(err) });
  }
}

/** Открыть ссылку скрипта в браузере — проверка, что он живой. */
function doGet() {
  return json_({ ok: true, hint: 'BAYERN form endpoint' });
}

/* ---------------- Рубеж 1: Turnstile ---------------- */

/**
 * Спрашивает у Cloudflare, человек ли заполнял форму.
 * Секретный ключ лежит в свойствах скрипта (Настройки проекта → Свойства скрипта),
 * а НЕ в этом файле: файл лежит в открытом репозитории на GitHub.
 * Пока ключ не задан, проверка пропускается — форма работает как раньше.
 */
function turnstileCheck_(token) {
  const secret = PropertiesService.getScriptProperties().getProperty('TURNSTILE_SECRET');
  if (!secret) return { ok: true, why: 'Turnstile ещё не настроен' };

  if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false, why: 'нет токена' };

  let res;
  try {
    res = UrlFetchApp.fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'post',
      payload: { secret: secret, response: token },
      muteHttpExceptions: true
    });
  } catch (err) {
    return { ok: false, why: 'Cloudflare недоступен: ' + err };
  }

  if (res.getResponseCode() !== 200) return { ok: false, why: 'ответ Cloudflare ' + res.getResponseCode() };

  let data;
  try { data = JSON.parse(res.getContentText()); } catch (err) { return { ok: false, why: 'непонятный ответ Cloudflare' }; }

  if (data.success !== true) return { ok: false, why: (data['error-codes'] || []).join(', ') || 'success=false' };
  if (data.action && data.action !== 'contact') return { ok: false, why: 'чужое действие: ' + data.action };
  if (ALLOWED_HOSTS.indexOf(String(data.hostname)) === -1) return { ok: false, why: 'чужой домен: ' + data.hostname };

  return { ok: true };
}

/* ---------------- Проверка полей ---------------- */

function validate_(d) {
  if (!d.name || !d.phone) return 'нет имени или телефона';
  if (!d.consent) return 'нет согласия на обработку данных';

  for (const field in LIMITS) {
    if (String(d[field] || '').length > LIMITS[field]) return 'поле «' + field + '» слишком длинное';
  }

  const digits = String(d.phone).replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return 'телефон не похож на телефон';

  if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(d.email))) return 'почта не похожа на почту';

  // Переносы строк в имени или телефоне — попытка подделать заголовки письма.
  if (/[\r\n]/.test(String(d.name) + String(d.phone) + String(d.email || ''))) return 'переносы строк в полях';

  return '';
}

/* ---------------- Рубеж 4: лимиты ---------------- */

/** Тот же номер повторно в течение REPEAT_WINDOW_SEC — заявка считается дублем. */
function isRepeat_(phone) {
  const cache = CacheService.getScriptCache();
  const key = 'phone:' + String(phone).replace(/\D/g, '').slice(-9);
  if (cache.get(key)) return true;
  cache.put(key, '1', REPEAT_WINDOW_SEC);
  return false;
}

/** Сколько заявок пришло в текущем часе (считая эту). */
function countThisHour_() {
  const cache = CacheService.getScriptCache();
  const key = 'hour:' + Math.floor(Date.now() / 3600000);
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 3600);
  return n;
}

/* ---------------- Пометка подозрительных заявок ---------------- */

/**
 * Заявка не отбрасывается — только помечается. Живой клиент дороже лишнего письма.
 * Флаги попадают в колонку «Флаг» и в тему письма значком ⚠.
 */
function spamFlags_(d) {
  const flags = [];
  const msg = String(d.message || '');
  const email = String(d.email || '');
  const lang = String(d.lang || '').toLowerCase();

  if (/https?:\/\/|www\.|t\.me\/|bit\.ly|tinyurl/i.test(msg)) flags.push('ссылка в сообщении');

  if (/whats\s?app|telegram|viber|signal|ватсап|вацап|телеграм|вайбер|\bmax\b|\bмакс\b/i.test(msg)) {
    flags.push('зовут в мессенджер');
  }

  if (/crypto|bitcoin|invest|\bseo\b|backlink|заработок|инвестиц|продвижени[ея] сайт|курс[ыа] валют/i.test(msg)) {
    flags.push('типичный спам');
  }

  // Сайт открыт по-армянски или по-русски, а пишут латиницей — обычно рассылка.
  if ((lang === 'hy' || lang === 'ru') && msg &&
      !/[\u0531-\u0587\u0400-\u04FF]/.test(msg) && /[a-z]{6,}/i.test(msg)) {
    flags.push('язык не совпадает с версией сайта');
  }

  // Случайный набор букв в адресе почты: пять согласных подряд человек не набирает.
  const localPart = email.split('@')[0] || '';
  if (/[bcdfghjklmnpqrstvwxz]{5,}/i.test(localPart)) flags.push('почта похожа на одноразовую');

  // Имя из одного слова плюс пустые остальные поля плюс сообщение только с номером.
  if (!d.company && !d.brand && /^[+\d\s()-]{7,}$/.test(msg.trim())) flags.push('в сообщении только номер');

  return flags;
}

/* ---------------- Письма ---------------- */

function sendMail_(d, when, sheet, flags) {
  const rows = [
    ['Тип', TYPES[d.type] || d.type],
    ['Имя', d.name],
    ['Компания', d.company],
    ['Телефон', d.phone],
    ['Email', d.email],
    ['Бренд', d.brand],
    ['Направление', DIRECTIONS[d.direction] || d.direction],
    ['Сообщение', d.message],
    ['Язык сайта', String(d.lang || '').toUpperCase()],
    ['Время', Utilities.formatDate(when, Session.getScriptTimeZone(), 'dd.MM.yyyy HH:mm')]
  ].filter(function (r) { return r[1]; });

  const warning = flags.length
    ? '<p style="margin:12px 0;padding:10px 12px;border-left:3px solid #C8781E;background:#FBF4EA">' +
      '<b>Проверьте, прежде чем отвечать.</b><br>Признаки спама: ' + escape_(flags.join(', ')) + '.<br>' +
      'Не переходите в мессенджеры по просьбе из заявки и не открывайте присланные файлы.</p>'
    : '';

  const html =
    '<div style="font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#26373F">' +
    '<h2 style="margin:0 0 4px">Новая заявка с сайта BAYERN</h2>' +
    warning +
    '<table cellpadding="6" style="border-collapse:collapse;margin-top:12px">' +
    rows.map(function (r) {
      return '<tr><td style="border:1px solid #E2E0DD;color:#4E6B78">' + r[0] + '</td>' +
             '<td style="border:1px solid #E2E0DD"><b>' + escape_(String(r[1])) + '</b></td></tr>';
    }).join('') +
    '</table>' +
    '<p style="margin-top:16px"><a href="' + sheet.getParent().getUrl() + '">Открыть таблицу заявок</a></p>' +
    '</div>';

  const subject = (flags.length ? '⚠ ' : '') + 'BAYERN — заявка: ' + oneLine_(d.name) + ' (' + oneLine_(d.phone) + ')';
  const options = { to: NOTIFY_EMAIL, subject: subject, htmlBody: html, name: 'Сайт BAYERN' };

  // «Ответить» ведёт сразу клиенту — но только если заявка не помечена флагом:
  // у спамеров в этом поле подставной адрес.
  if (d.email && !flags.length) options.replyTo = d.email;

  MailApp.sendEmail(options);
}

/** Одно письмо на случай наплыва — дальше заявки копятся в таблице молча. */
function sendFloodAlert_(sheet) {
  MailApp.sendEmail({
    to: NOTIFY_EMAIL,
    subject: '⚠ BAYERN — слишком много заявок за час',
    name: 'Сайт BAYERN',
    htmlBody:
      '<div style="font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#26373F">' +
      '<p>За последний час с сайта пришло больше ' + MAX_MAILS_PER_HOUR + ' заявок. Похоже на наплыв спама.</p>' +
      '<p>Письма по следующим заявкам в этом часе отправляться не будут, чтобы не выжечь суточный лимит почты. ' +
      'Сами заявки никуда не денутся — они пишутся в таблицу.</p>' +
      '<p><a href="' + sheet.getParent().getUrl() + '">Открыть таблицу заявок</a></p></div>'
  });
}

/* ---------------- Таблица и мелочи ---------------- */

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    sh.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 140);
    sh.setColumnWidth(9, 320);
  } else if (sh.getLastColumn() < HEADERS.length) {
    // Таблица создана старой версией скрипта — дописываем недостающие заголовки.
    const from = sh.getLastColumn() + 1;
    const missing = HEADERS.slice(from - 1);
    sh.getRange(1, from, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  return sh;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function escape_(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
}

/** Для темы письма: без переносов строк, чтобы нельзя было подделать заголовки. */
function oneLine_(s) {
  return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
}

/** Кнопка «Выполнить» в редакторе: проверка, что таблица и письмо работают. */
function testZayavka() {
  doPost({ postData: { contents: JSON.stringify({
    type: 'client', name: 'Тестовая заявка', company: 'BAYERN', phone: '+374 55 105500',
    email: NOTIFY_EMAIL, brand: 'Weber MT', message: 'Проверка формы', lang: 'ru',
    page: 'https://bayern.am/', consent: 'on', t: 15000
  }) } });
}
