import { useEffect, useRef, useState } from 'react';
import { useApp } from '../App.tsx';
import { api } from '../api.ts';
import { IconMovieMode, IconQr, IconSetupMode, IconTelegram } from '../icons.tsx';
import { panHint, zoomHint } from '../platform.ts';

// Оглавление слева: группы и разделы страницы. id раздела — «faq-<id>»; на часть из них ведут кнопки
// из «Замечаний» (qr-screen, tc-run, tc-preset, audio, manual-sync, raw) — менять их нельзя.
const NAV = [
  { group: 'Перед съёмкой', items: [
    { id: 'basics', label: 'Быстрая проверка' },
    { id: 'qr-screen', label: 'Экран синхронизации' },
    { id: 'tcub', label: 'Тайм-код на Sony' },
    { id: 'external-tc', label: 'Внешний тайм-код' },
    { id: 'other', label: 'Другие камеры' },
    { id: 'recorders', label: 'Рекордеры' },
  ] },
  { group: 'После съёмки', items: [
    { id: 'copy', label: 'Как добавить материал' },
    { id: 'proxy', label: 'Прокси и предпросмотр' },
    { id: 'raw', label: 'BRAW, R3D и RAW' },
    { id: 'audio-sync', label: 'Какой режим выбрать' },
    { id: 'timeline', label: 'Как проверить стыки' },
    { id: 'import', label: 'Экспорт в монтаж' },
    { id: 'about', label: 'О программе' },
  ] },
];

// Путь по меню камеры — как в справке Sony: MENU → (значок) Раздел → [Пункт] → значение.
type Crumb = string | { icon: 'movie' | 'setup'; label: string };
function MenuPath({ path, value }: { path: Crumb[]; value?: string }) {
  return (
    <span className="menu-path">
      {path.map((c, i) => (
        <span key={i} className="menu-step">
          {i > 0 && <span className="menu-arrow">→</span>}
          {typeof c === 'string' ? (
            <span className={c === 'MENU' ? 'menu-key' : 'menu-item'}>{c}</span>
          ) : (
            <span className="menu-item with-icon">
              {c.icon === 'movie' ? <IconMovieMode className="menu-icon movie" /> : <IconSetupMode className="menu-icon" />}
              {c.label}
            </span>
          )}
        </span>
      ))}
      {value && (
        <span className="menu-step">
          <span className="menu-arrow">→</span>
          <span className="menu-value">{value}</span>
        </span>
      )}
    </span>
  );
}

const SHOOT: Crumb = { icon: 'movie', label: 'Съёмка' };
const SETUP: Crumb = { icon: 'setup', label: 'Настройка' };

export function FaqPage() {
  const { state, dispatch } = useApp();
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState('basics');

  const go = (id: string) => ref.current?.querySelector<HTMLElement>(`#faq-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  useEffect(() => {
    if (!state.faqAnchor || !ref.current) return;
    const el = ref.current.querySelector<HTMLElement>(`#faq-${state.faqAnchor}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.add('flash');
    const t = setTimeout(() => el.classList.remove('flash'), 1800);
    return () => clearTimeout(t);
  }, [state.faqAnchor]);

  // Подсветка в оглавлении — раздел, верх которого последним прошёл верх страницы.
  useEffect(() => {
    const page = ref.current;
    if (!page) return;
    const ids = NAV.flatMap((g) => g.items.map((i) => i.id));
    const onScroll = () => {
      const top = page.getBoundingClientRect().top + 80;
      let cur = ids[0];
      for (const id of ids) {
        const el = page.querySelector<HTMLElement>(`#faq-${id}`);
        if (el && el.getBoundingClientRect().top <= top) cur = id;
      }
      // Внизу страницы последние короткие разделы до верха не доходят — отмечаем последний.
      if (page.scrollTop + page.clientHeight >= page.scrollHeight - 4) cur = ids[ids.length - 1];
      setActive(cur);
    };
    onScroll();
    page.addEventListener('scroll', onScroll, { passive: true });
    return () => page.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <div className="page faq-page" ref={ref}>
      <div className="faq-shell">
        <nav className="faq-nav" aria-label="Разделы">
          {NAV.map((g) => (
            <div key={g.group} className="faq-nav-group">
              <div className="faq-nav-title">{g.group}</div>
              {g.items.map((i) => (
                <button key={i.id} className={`faq-nav-item ${active === i.id ? 'on' : ''}`} onClick={() => go(i.id)}>{i.label}</button>
              ))}
            </div>
          ))}
        </nav>

        <div className="faq">
          <header className="faq-hero">
            <h1>Настройка камер</h1>
            <p className="lead">До первого дубля запишите короткую пробу на все камеры и рекордеры. Проверьте, что на каждой записи слышно один и тот же хлопок.</p>
          </header>

          <section id="faq-basics" className="faq-card">
            <h2>Перед съёмкой</h2>
            <div className="source-grid">
              <div id="faq-clock" className="source">
                <div className="source-name">1. Сверьте часы</div>
                <p>Проверьте дату, время и часовой пояс по одному телефону. После смены аккумулятора убедитесь, что часы не сбились.</p>
              </div>
              <div id="faq-audio" className="source">
                <div className="source-name">2. Включите звук</div>
                <p>Даже с отдельным рекордером оставьте микрофон камеры включённым. Послушайте пробу в наушниках. Речь должна быть разборчивой, без перегруза.</p>
              </div>
              <div id="faq-manual-sync" className="source">
                <div className="source-name">3. Снимите хлопок</div>
                <p>Хлопните в ладоши в поле зрения камер. На монтаже сравните кадр, где ладони сомкнулись. Повторите после перерыва и в конце длинного дубля.</p>
              </div>
            </div>
            <p>На стадионе или в большом зале микрофоны слышат один удар в разное время. Проверьте кадр удара по мячу или другое общее движение.</p>
          </section>

          <section id="faq-qr-screen" className="faq-card featured">
            <div className="featured-title">
              <span className="featured-icon"><IconQr /></span>
              <div>
                <h2>Экран синхронизации</h2>
                <p className="muted-line">Пригодится, если камеры далеко друг от друга или у них нет общего звука.</p>
              </div>
              <button className="btn primary featured-btn" onClick={() => dispatch({ type: 'qr-screen', open: true })}>Открыть экран синхронизации</button>
            </div>
            <ol className="flow">
              <li><b>Снимите код каждой камерой по 5–10 секунд.</b> Можно по очереди, до или после съёмки. Весь код должен быть в кадре, в фокусе и без бликов. Между дублем и съёмкой кода не меняйте часы и тайм-код.</li>
              <li>В TimesynCam найдите кадр с кодом. Щёлкните по нему правой кнопкой и нажмите <b>«Выбрать контрольным кадром»</b>. Повторите для каждой камеры.</li>
              <li>Нажмите <b>«Синхронизировать» → «Контрольный кадр + тайм-код + звук»</b>. Если код не прочитался, откройте «Замечания» и попробуйте другой кадр.</li>
            </ol>
          </section>

          <section id="faq-tcub" className="faq-card">
            <h2>Как настроить тайм-код на Sony</h2>
            <p>Пример для α7 IV. На других моделях названия пунктов могут отличаться.</p>
            <MenuPath path={['MENU', SETUP, 'Регион/дата/время']} />
            <p>Сначала сверьте часы. Затем откройте <MenuPath path={['MENU', SHOOT, 'TC/UB']} /> и настройте счётчик для обычной видеосъёмки.</p>
            <table className="tc-table">
              <thead><tr><th>Пункт меню</th><th>Выберите</th><th>Что это даёт</th></tr></thead>
              <tbody>
                <tr id="faq-tc-preset"><td className="mono">Time Code Make</td><td><span className="tc-val">Preset</span></td><td>Используется заданное вами значение. В режиме Regenerate счёт продолжается с последнего клипа на карте, без пауз между дублями.</td></tr>
                <tr id="faq-tc-run"><td className="mono">Time Code Run</td><td><span className="tc-val">Free Run</span></td><td>Счётчик идёт и между дублями. В Rec Run он останавливается вместе с записью.</td></tr>
                <tr><td className="mono">Time Code Preset</td><td><span className="tc-val">Время суток</span></td><td>Задайте текущее время вручную, если нет общего генератора. Так проще найти нужный дубль.</td></tr>
                <tr id="faq-ub"><td className="mono">User Bit Time Rec</td><td><span className="tc-val soft">По желанию</span></td><td>Камера дополнительно запишет показания часов. Для работы TimesynCam это необязательно.</td></tr>
              </tbody>
            </table>
            <p><b>Free Run сохраняет паузы между дублями.</b> У двух камер счётчики всё равно могут расходиться. Для сверки запишите общий звук или снимите код.</p>
            <p>На α7 IV в режиме S&amp;Q звук не записывается. Если нужен синхронный звук, снимайте в обычном режиме видео.</p>
          </section>

          <section id="faq-external-tc" className="faq-card">
            <h2>Если есть внешний генератор тайм-кода</h2>
            <p>Согласуйте частоту тайм-кода и формат счёта на всех устройствах. Подайте один и тот же тайм-код на камеры и рекордер. Сравните показания перед записью и после перерыва.</p>
            <p>На Sony FX30 с адаптером VMC-BNCM1 проверьте, появился ли <b>EXT-LK</b>. В карточке камеры выбирайте <b>«Точный — синхронизирован»</b>, только если уверены в общем тайм-коде. Тогда звук служит для проверки и не сдвигает эту камеру.</p>
          </section>

          <section id="faq-other" className="faq-card">
            <h2>Другие камеры и телефоны</h2>
            <p>Если в меню есть <b>Free Run</b>, включите его. На телефоне проверьте местное время, на экшн-камере сверьте часы через её приложение. Если тайм-кода нет, снимите экран синхронизации и запишите общий звук.</p>
          </section>

          <section id="faq-recorders" className="faq-card">
            <h2>Рекордеры</h2>
            <p>Если рекордер поддерживает WAV с отметкой времени (BWF), выберите этот формат. Проверьте часы рекордера. Когда пишете звук с пульта, по возможности запишите и зал на отдельный канал. Так проще найти общий звук с камерами.</p>
          </section>

          <h2 className="faq-group">После съёмки</h2>
          <section id="faq-copy" className="faq-card">
            <h2>Как добавить материал</h2>
            <p>Скопируйте каждую карту целиком в отдельную папку. Сохраните имена файлов и папки с прокси. У Sony оставьте рядом с видео файлы вроде <span className="path">C0001M01.XML</span>. В них могут быть время съёмки и тайм-код.</p>
            <p>Перетащите папки на вкладку «Синхронизация». Проверьте, что у каждой камеры и рекордера своя дорожка. Следующую карту той же камеры можно перетащить прямо на её дорожку.</p>
          </section>

          <section id="faq-proxy" className="faq-card">
            <h2>Прокси и предпросмотр</h2>
            <p>Если тяжёлое видео воспроизводится рывками, включите запись прокси перед съёмкой. На α7 IV подойдёт <b>XAVC S HD</b>, если он доступен при выбранной частоте кадров.</p>
            <p>В карточке камеры откройте «Подробнее» и проверьте, сколько прокси найдено. Для проверки на слух выключите видео. В режиме «Только аудио» сверка звука работает как обычно.</p>
          </section>

          <section id="faq-raw" className="faq-card">
            <h2>BRAW, R3D и другие RAW</h2>
            <p>Если TimesynCam не открывает исходники, сделайте в монтажной программе копии в ProRes или H.264. Сохраните начало тайм-кода, частоту кадров, длительность и звук. После замены копий на оригиналы проверьте стыки.</p>
          </section>

          <section id="faq-audio-sync" className="faq-card">
            <h2>Что выбрать в меню «Синхронизировать»</h2>
            <div className="source-grid">
              <div className="source"><div className="source-name">Тайм-код + звук</div><p>Начните с этого варианта. Программа расставит клипы по времени и уточнит их положение по общему звуку.</p></div>
              <div className="source"><div className="source-name">Контрольный кадр + тайм-код + звук</div><p>Выберите, если снимали экран синхронизации и отметили кадры с кодом.</p></div>
              <div className="source"><div className="source-name">Только тайм-код</div><p>Для быстрой раскладки по тайм-коду и часам камер. Программа пропустит проверку по звуку.</p></div>
            </div>
            <p>Наведите мышь на <b>«Сверяю звук»</b>, чтобы увидеть текущий этап. «Пауза» позволяет продолжить с того же места. «Остановить» прерывает сверку по звуку.</p>
          </section>

          <section id="faq-timeline" className="faq-card">
            <h2>Как проверить стыки</h2>
            <div className="legend">
              <div className="legend-row"><span className="swatch unsure" /><div><b>Жёлтый пунктир.</b> Место клипа требует проверки. Нажмите на число у дорожки, чтобы перейти к следующему такому клипу.</div></div>
              <div className="legend-row"><span className="swatch alone" /><div><b>Серый пунктир.</b> В это время писала только одна камера. Сравнить её звук с другой записью нельзя.</div></div>
              <div className="legend-row"><span className="diamonds"><i className="d set" /><i className="d ok" /><i className="d off" /></span><div><b>Ромбы.</b> Зелёный отмечает поправку по звуку, белый подтверждает её. Серое совпадение программа не использовала.</div></div>
              <div className="legend-row"><span className="swatch order" /><div><b>Порядок дорожек.</b> При сортировке по длительности камера с самым длинным материалом окажется внизу, остальные над ней.</div></div>
            </div>
            <p>Нажмите «Волна» и приблизьте хлопок ({zoomHint}). Для прокрутки по времени используйте {panHint}. <b>M</b> выключает звук дорожки, <b>S</b> позволяет послушать её отдельно. Сравните звук и движение губ в начале и конце записи.</p>
            <p>Откройте <b>«Замечания» → «Показать на таймлинии»</b>. Если программа предлагает поправку, нажмите <b>«Применить сдвиг»</b> и снова проверьте стык. До следующей синхронизации можно нажать <b>«Вернуть обратно»</b>.</p>
          </section>

          <section id="faq-import" className="faq-card">
            <h2>Как открыть результат в монтажной программе</h2>
            <div className="import-grid">
              <div className="import-app">
                <div className="source-name">DaVinci Resolve</div>
                <p>Для обычной таймлинии с парами <b>V1/A1, V2/A2</b> выберите <b>FCPXML</b>. Стереозвук камеры займёт одну дорожку. Рекордеры будут ниже.</p>
                <p>Если левый и правый каналы нужны отдельно, выберите <b>DaVinci Resolve — XML</b>. Откройте файл через <span className="path">File → Import → Timeline</span>.</p>
              </div>
              <div className="import-app">
                <div className="source-name">Premiere Pro</div>
                <p>Выберите <b>Premiere Pro — XML</b>. В Premiere откройте <span className="path">File → Import</span> и укажите файл .xml. Звук каждого канала будет на отдельной дорожке.</p>
              </div>
            </div>
            <p>Оставьте исходники на месте. Если звук постепенно расходится с видео, включите «Исправлять дрейф рекордеров» перед сверкой по звуку. Сравнить с оригиналом можно внизу окна. В монтаж попадёт выбранный вариант. Если использовали коррекцию, сохраните и подпапку «TimesynCam Drift» рядом с исходниками.</p>
          </section>

          <section id="faq-about" className="faq-card about">
            <h2>TimesynCam {__APP_VERSION__}</h2>
            <p>Автор — Andrey Grebenikov. Лицензия GNU GPL v3 или новее. Для чтения медиа используется FFmpeg.</p>
            <p><button className="link" onClick={() => void api.openLink('github')}>Исходный код и версии</button>
              {' · '}<button className="link link-icon" onClick={() => void api.openLink('telegram')}><IconTelegram className="icon" /> Telegram</button>
              {' · '}<button className="link" onClick={() => void api.openLink('support')}>Поддержать проект</button></p>
          </section>
        </div>
      </div>
    </div>
  );
}
