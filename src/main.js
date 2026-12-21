import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import './style.css';

const app = document.querySelector('#app');
app.innerHTML = `
  <header><div><h1>FindMusic</h1><p>Музыка и видео на вашем компьютере</p></div><div class="header-actions"><label class="volume">Громкость <input id="volume" type="range" min="0" max="100"><span id="volume-value"></span></label><button id="scan" disabled>Сканировать диски</button></div></header>
  <div class="drives"><strong>Сканировать диски:</strong><div id="drive-list" class="drive-list">Загрузка списка дисков…</div><span>Отметьте нужные диски. Остальные приложение не будет читать.</span></div>
  <div class="settings"><label>Показывать <select id="mode"><option value="music">Музыку</option><option value="uncertain">Неопределённое</option><option value="all">Все медиафайлы</option></select></label><button id="folders-button" type="button">Папки с файлами</button><div class="folder-control"><input id="folder-input" placeholder="Папка, которую не сканировать (например, D:\\Games)"><button id="add-folder">Исключить папку</button></div><div id="excluded-list" class="excluded-list"></div><div id="folders-panel" class="folders-panel" hidden></div></div>
  <main><section class="library"><div class="toolbar"><input id="search" type="search" placeholder="Поиск по названию или пути" disabled><span id="count">Файлов пока нет</span></div><div id="progress" class="progress"></div><div id="status" class="status">Нажмите «Сканировать диски», чтобы найти медиафайлы.</div><div id="list" class="list"></div></section>
  <aside><div id="preview" class="preview">Выберите файл из списка</div><div id="details" class="details"></div></aside></main>`;

const scanButton = document.querySelector('#scan');
const volumeSlider = document.querySelector('#volume');
const volumeValue = document.querySelector('#volume-value');
const mode = document.querySelector('#mode');
const folderInput = document.querySelector('#folder-input');
const addFolderButton = document.querySelector('#add-folder');
const excludedList = document.querySelector('#excluded-list');
const foldersButton = document.querySelector('#folders-button');
const foldersPanel = document.querySelector('#folders-panel');
const driveList = document.querySelector('#drive-list');
const search = document.querySelector('#search');
const list = document.querySelector('#list');
const status = document.querySelector('#status');
const progress = document.querySelector('#progress');
const count = document.querySelector('#count');
const preview = document.querySelector('#preview');
const details = document.querySelector('#details');
let files = [];
const classifications = new Map();
let selected = null;
let activeMedia = null;
let availableDrives = [];
let includedDrives = new Set(JSON.parse(localStorage.getItem('includedDrives') || '[]'));
let excludedFolders = JSON.parse(localStorage.getItem('excludedFolders') || '[]');
let currentVolume = Number(localStorage.getItem('volume') ?? 30);
if (!Number.isFinite(currentVolume)) currentVolume = 30;
currentVolume = Math.max(0, Math.min(100, currentVolume));
volumeSlider.value = String(currentVolume);
volumeValue.textContent = `${currentVolume}%`;
volumeSlider.addEventListener('input', () => {
  currentVolume = Number(volumeSlider.value);
  volumeValue.textContent = `${currentVolume}%`;
  localStorage.setItem('volume', String(currentVolume));
  if (activeMedia) activeMedia.volume = currentVolume / 100;
});

const gamePath = /(?:^|[\\/])(steamapps|epic games|gog games|xboxgames|games|game|origin games|ubisoft game launcher)(?:[\\/]|$)|[\\/](?:torrent|torrents)[\\/][^\\/]+[\\/](?:ost|soundtrack|sounds|audio|sfx)[\\/]/i;
const audioExtensions = new Set(['mp3','m4a','aac','wav','flac','ogg','opus','wma','mp4']);
mode.value = ['music','uncertain','all'].includes(localStorage.getItem('mode')) ? localStorage.getItem('mode') : 'music';
mode.addEventListener('change', () => { localStorage.setItem('mode', mode.value); renderList(); });

function renderExcludedFolders() {
  excludedList.replaceChildren();
  for (const folder of excludedFolders) {
    const item = document.createElement('span'); item.className = 'excluded-item';
    const name = document.createElement('span'); name.textContent = folder;
    const remove = document.createElement('button'); remove.textContent = '×'; remove.title = 'Убрать исключение';
    remove.addEventListener('click', () => { excludedFolders = excludedFolders.filter(value => value !== folder); localStorage.setItem('excludedFolders', JSON.stringify(excludedFolders)); renderExcludedFolders(); renderList(); renderFolderGroups(); });
    item.append(name, remove); excludedList.append(item);
  }
}
function addExcludedFolder(value) {
  const folder = value.trim().replace(/[\\/]+$/, '');
  if (!/^[a-z]:[\\/]/i.test(folder)) { alert('Укажите полный путь к папке, например D:\\Games'); return; }
  if (!excludedFolders.some(value => value.toLocaleLowerCase() === folder.toLocaleLowerCase())) excludedFolders.push(folder);
  localStorage.setItem('excludedFolders', JSON.stringify(excludedFolders));
  folderInput.value = '';
  renderExcludedFolders();
  renderList();
  renderFolderGroups();
}
addFolderButton.addEventListener('click', () => addExcludedFolder(folderInput.value));
folderInput.addEventListener('keydown', event => { if (event.key === 'Enter') addExcludedFolder(folderInput.value); });
renderExcludedFolders();

function groupPaths(path) {
  const parts = path.replace(/\//g, '\\').split('\\');
  const groups = new Set([parts.slice(0, -1).join('\\')]);
  const markers = new Set(['torrent','torrents','steamapps','games','game','epic games','gog games','xboxgames']);
  for (let i = 1; i < parts.length - 2; i++) {
    if (!markers.has(parts[i].toLocaleLowerCase())) continue;
    groups.add(parts.slice(0, i + 1).join('\\'));
    const child = parts[i].toLocaleLowerCase() === 'steamapps' && parts[i + 1]?.toLocaleLowerCase() === 'common' ? i + 3 : i + 2;
    if (child < parts.length) groups.add(parts.slice(0, child).join('\\'));
  }
  return groups;
}

function renderFolderGroups() {
  foldersPanel.replaceChildren();
  if (!files.length) { foldersPanel.textContent = 'Папки появятся после сканирования.'; return; }
  const counts = new Map();
  for (const file of files) for (const folder of groupPaths(file.path)) counts.set(folder, (counts.get(folder) || 0) + 1);
  const groups = [...counts].sort((a,b) => b[1] - a[1]).slice(0, 60);
  const heading = document.createElement('p'); heading.textContent = 'Крупные папки сверху. Нажмите «Скрыть», чтобы убрать всю папку из списка и следующих сканирований.';
  foldersPanel.append(heading);
  for (const [folder, total] of groups) {
    const row = document.createElement('div'); row.className = 'folder-row';
    const name = document.createElement('span'); name.textContent = folder;
    const amount = document.createElement('strong'); amount.textContent = total.toLocaleString('ru-RU');
    const hide = document.createElement('button'); hide.textContent = 'Скрыть';
    hide.disabled = excludedFolders.some(value => value.toLocaleLowerCase() === folder.toLocaleLowerCase());
    hide.addEventListener('click', () => addExcludedFolder(folder));
    row.append(name, amount, hide); foldersPanel.append(row);
  }
}
foldersButton.addEventListener('click', () => { foldersPanel.hidden = !foldersPanel.hidden; });

async function loadDrives() {
  try {
    availableDrives = await invoke('list_drives');
    driveList.replaceChildren();
    for (const drive of availableDrives) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox'; input.checked = includedDrives.has(drive);
      input.addEventListener('change', () => {
        if (input.checked) includedDrives.add(drive); else includedDrives.delete(drive);
        localStorage.setItem('includedDrives', JSON.stringify([...includedDrives]));
        scanButton.disabled = !availableDrives.some(item => includedDrives.has(item));
      });
      label.append(input, document.createTextNode(` ${drive}`));
      driveList.append(label);
    }
    scanButton.disabled = !availableDrives.some(item => includedDrives.has(item));
  } catch (error) { driveList.textContent = `Не удалось получить список дисков: ${error}`; }
}

function renderList() {
  const query = search.value.trim().toLocaleLowerCase();
  const isExcluded = path => excludedFolders.some(folder => {
    const prefix = folder.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLocaleLowerCase();
    const candidate = path.replace(/\//g, '\\').toLocaleLowerCase();
    return candidate.startsWith(`${prefix}\\`);
  });
  const visible = files.filter(file => {
    if (isExcluded(file.path)) return false;
    if (mode.value === 'all') return true;
    const category = classifications.get(file.path)?.category;
    if (category) return category === mode.value;
    return mode.value === 'music' && audioExtensions.has(file.extension) && !gamePath.test(file.path);
  });
  const matches = query ? visible.filter(file => `${file.name} ${file.path}`.toLocaleLowerCase().includes(query)) : visible;
  count.textContent = `${matches.length} из ${files.length}`;
  list.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const file of matches.slice(0, 1000)) {
    const row = document.createElement('button');
    row.className = `row ${selected?.path === file.path ? 'selected' : ''}`;
    const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = file.extension.toUpperCase();
    const names = document.createElement('span'); names.className = 'names';
    const title = document.createElement('strong'); title.textContent = file.name;
    const path = document.createElement('small'); path.textContent = file.path;
    names.append(title, path); row.append(badge, names);
    row.addEventListener('click', () => selectFile(file));
    fragment.append(row);
  }
  list.append(fragment);
  status.textContent = matches.length > 1000 ? `Показаны первые 1000 результатов. Уточните поиск.` : matches.length === 0 ? 'Ничего не найдено.' : '';
}

async function selectFile(file) {
  selected = file;
  renderList();
  preview.replaceChildren();
  activeMedia = null;
  details.replaceChildren();
  const title = document.createElement('h2'); title.textContent = file.name;
  const path = document.createElement('p'); path.className = 'fullpath'; path.textContent = file.path;
  const reveal = document.createElement('button'); reveal.textContent = 'Показать в Проводнике';
  reveal.addEventListener('click', async () => { try { await invoke('reveal_media', {path: file.path}); } catch (error) { alert(error); } });
  details.append(title, path, reveal);
  const exclude = document.createElement('button'); exclude.textContent = 'Исключить эту папку';
  exclude.addEventListener('click', () => {
    addExcludedFolder(file.path.slice(0, file.path.lastIndexOf('\\')));
    activeMedia?.pause(); activeMedia = null; selected = null;
    preview.replaceChildren('Выберите файл из списка'); details.replaceChildren();
    status.textContent = 'Папка скрыта и будет пропущена при следующем сканировании.';
  });
  details.append(exclude);
  const remove = document.createElement('button');
  remove.className = 'delete-button'; remove.textContent = 'Удалить трек';
  remove.addEventListener('click', async () => {
    if (!window.confirm(`Переместить файл в корзину?\n\n${file.path}`)) return;
    remove.disabled = true;
    if (selected === file && activeMedia) {
      activeMedia.pause(); activeMedia.removeAttribute('src'); activeMedia.load(); activeMedia = null;
    }
    try {
      await invoke('delete_media', {path: file.path});
      files = files.filter(item => item.path !== file.path);
      classifications.delete(file.path);
      if (selected === file) {
        selected = null;
        preview.replaceChildren('Выберите файл из списка');
        details.replaceChildren();
      }
      renderList(); renderFolderGroups();
      status.textContent = 'Файл перемещён в корзину.';
    } catch (error) {
      status.textContent = `Не удалось удалить файл: ${error}`;
      remove.disabled = false;
      if (selected === file) selectFile(file);
    }
  });
  details.append(remove);
  try {
    await invoke('prepare_media', {path: file.path});
    if (selected !== file) return;
    const mediaUrl = convertFileSrc(file.path);
    function makeMedia(tag) {
      const media = document.createElement(tag);
      media.controls = true; media.autoplay = true; media.volume = currentVolume / 100;
      media.addEventListener('volumechange', () => {
        currentVolume = Math.round(media.volume * 100);
        volumeSlider.value = String(currentVolume);
        volumeValue.textContent = `${currentVolume}%`;
        localStorage.setItem('volume', String(currentVolume));
      });
      media.addEventListener('error', () => { status.textContent = 'Не удалось воспроизвести файл. Возможно, системе не хватает кодека.'; });
      media.src = mediaUrl;
      return media;
    }
    const element = makeMedia(['mp4','webm','mkv','avi','mov'].includes(file.extension) ? 'video' : 'audio');
    activeMedia = element;
    preview.append(element);
    let coverPath = null;
    let metadataReady = element.tagName === 'AUDIO';
    let coverShown = false;
    function showCover() {
      if (!coverPath || !metadataReady || coverShown || selected !== file) return;
      if (element.tagName === 'VIDEO' && element.videoWidth > 0) {
        coverShown = true;
        const thumbnail = document.createElement('img');
        thumbnail.className = 'cover-thumbnail'; thumbnail.alt = `Обложка: ${file.name}`;
        thumbnail.src = convertFileSrc(coverPath);
        thumbnail.addEventListener('error', () => thumbnail.remove());
        details.prepend(thumbnail);
        return;
      }
      coverShown = true;
      const cover = document.createElement('img');
      cover.className = 'cover'; cover.alt = `Обложка: ${file.name}`;
      cover.src = convertFileSrc(coverPath);
      cover.addEventListener('error', () => cover.remove());
      if (element.tagName === 'VIDEO') {
        const position = element.currentTime;
        element.pause();
        const audio = makeMedia('audio');
        audio.addEventListener('loadedmetadata', () => { if (position > 0) audio.currentTime = position; }, {once:true});
        activeMedia = audio;
        preview.replaceChildren(cover, audio);
      } else preview.prepend(cover);
    }
    if (element.tagName === 'VIDEO') element.addEventListener('loadedmetadata', () => { metadataReady = true; showCover(); }, {once:true});
    try { coverPath = await invoke('prepare_cover', {path: file.path}); showCover(); }
    catch (error) { console.warn('Не удалось загрузить обложку:', error); }
  } catch (error) { status.textContent = String(error); }
}

scanButton.addEventListener('click', async () => {
  scanButton.disabled = true; search.disabled = true;
  driveList.querySelectorAll('input').forEach(input => { input.disabled = true; });
  status.textContent = 'Сканирование дисков…';
  progress.textContent = 'Подготовка к сканированию…';
  let unlisten = null;
  let lastProcessed = 0;
  try {
    unlisten = await listen('scan-progress', event => {
      const {drive, processed, found} = event.payload;
      lastProcessed = processed;
      progress.textContent = `${drive} · проверено файлов: ${processed.toLocaleString('ru-RU')} · найдено медиа: ${found.toLocaleString('ru-RU')}`;
    });
    const excludedDrives = availableDrives.filter(drive => !includedDrives.has(drive));
    files = await invoke('scan_media', {excludedDrives, excludedFolders});
    classifications.clear();
    search.disabled = false;
    renderList();
    renderFolderGroups();
    progress.textContent = `Обход завершён · проверено файлов: ${lastProcessed.toLocaleString('ru-RU')} · найдено медиа: ${files.length.toLocaleString('ru-RU')}. Чтение метаданных…`;
    let unlistenClassification = null;
    let renderPending = false;
    try {
      unlistenClassification = await listen('classification-progress', event => {
        const {processed, total, results} = event.payload;
        for (const result of results) classifications.set(result.path, result);
        progress.textContent = `Метаданные: ${processed.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')} · найдено медиа: ${files.length.toLocaleString('ru-RU')}`;
        if (!renderPending) {
          renderPending = true;
          setTimeout(() => { renderPending = false; renderList(); }, 200);
        }
      });
      const results = await invoke('classify_media', {paths: files.map(file => file.path)});
      for (const result of results) classifications.set(result.path, result);
      renderList();
      progress.textContent = `Готово · проверено файлов: ${lastProcessed.toLocaleString('ru-RU')} · музыка: ${[...classifications.values()].filter(item => item.category === 'music').length.toLocaleString('ru-RU')} · неопределённое: ${[...classifications.values()].filter(item => item.category === 'uncertain').length.toLocaleString('ru-RU')}`;
    } catch (error) { status.textContent = `Не удалось прочитать метаданные: ${error}`; }
    finally { if (unlistenClassification) unlistenClassification(); }
  } catch (error) { status.textContent = `Ошибка сканирования: ${error}`; }
  finally {
    if (unlisten) unlisten();
    driveList.querySelectorAll('input').forEach(input => { input.disabled = false; });
    scanButton.disabled = !availableDrives.some(drive => includedDrives.has(drive));
  }
});
search.addEventListener('input', renderList);
loadDrives();
