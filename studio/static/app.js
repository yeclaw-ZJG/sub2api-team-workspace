'use strict';

(() => {
  const APP_BASE = new URL('/workspace/embed/studio/', document.baseURI);
  const API_BASE = new URL('api/', APP_BASE);
  const scope = document.getElementById('studioScope').content;
  const activeKey = 'team.studio.active.' + scope;
  let draftTimer = null;
  let historyVersion = 0;
  let sessionEnded = false;
  const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
  const EDIT_MIN_PIXELS = 655360;
  const EDIT_MAX_PIXELS = 8294400;
  const EDIT_MAX_SIDE = 3840;
  const EDIT_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
  const EDIT_MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
  const EDIT_MAX_IMAGES = 8;
  const $ = (id) => document.getElementById(id);
  const elements = Object.fromEntries([
    'connectionStatus', 'generationForm', 'prompt', 'promptCount', 'optimizeButton', 'undoButton', 'optimizeHint',
    'modelSelect', 'modelHint', 'refreshModelsButton', 'catalogNotice', 'primaryParameters', 'advancedParameters',
    'automaticParameters', 'advancedSettings', 'generateButton', 'messageBox', 'resultMeta', 'reuseButton',
    'expandButton', 'downloadButton', 'emptyState', 'taskState', 'taskEyebrow', 'taskTitle', 'taskDescription',
    'taskElapsed', 'resumeTaskButton', 'resultState', 'resultImage', 'imageExpandButton', 'resultThumbnails',
    'resultCaption', 'resultPrompt', 'historyCount', 'clearHistoryButton', 'historyEmpty', 'historyList',
    'imageDialog', 'dialogImage', 'dialogDownload', 'creationMode', 'generateModeButton', 'editModeButton',
    'editImageSection', 'editImagePicker', 'sourceImageInput', 'chooseImageButton', 'editImageEmpty', 'editImagePreview',
    'sourceImageList', 'sourceImageSummary', 'addSourceImagesButton', 'clearSourceImagesButton',
    'referenceGuidance', 'editSizeSettings', 'editSizeMode', 'editOutputHint'
  ].map((id) => [id, $(id)]));

  const examples = {
    portrait: '一位短发女性站在海边的旧灯塔旁，傍晚的风吹动米色风衣，远处是雾蓝色海面，温暖的侧逆光，35mm 电影胶片质感，安静而有故事感的肖像摄影。',
    product: '一瓶透明玻璃香水置于浅米色石台上，旁边散落着白色花瓣与一小枝橄榄叶，柔和晨光穿过纱帘，细腻的玻璃折射和自然阴影，高级、干净、极简的商业产品摄影。',
    illustration: '一只橘色小狐狸在月亮上的小书店读书，窗外漂浮着发光的星星与蓝紫色云朵，温暖的室内灯光，丰富的纸张纹理，充满童话气息的手绘插画。'
  };
  const state = {
    catalog: null, catalogLoading: false, catalogFailed: false, models: [], fields: new Map(),
    busy: null, activeJob: null, pollVersion: 0, timer: null, paused: false, previousPrompt: null,
    history: [], current: null, imageIndex: 0, mode: 'generate', editImages: [],
    editPreparing: false, editSelectionVersion: 0, editImageId: 0, editReferenceId: null, editSizeMode: 'reference'
  };

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function selectionHeaders() {
    // IDs come from the portal on every request, including a retry or a poll.
    // Never serialize the parent object, the chosen chat model, or a key value.
    const id = (value) => {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
      return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) ? value : '';
    };
    try {
      const selection = window.parent.teamToolSelection?.();
      return { 'X-Team-Text-ID': id(selection?.text), 'X-Team-Image-ID': id(selection?.image) };
    } catch {
      return { 'X-Team-Text-ID': '', 'X-Team-Image-ID': '' };
    }
  }

  function rememberTask(job) {
    // Only a resume pointer lives in this tab. Prompts and images stay server-side.
    try {
      if (job) sessionStorage.setItem(activeKey, JSON.stringify({ id: job.id, type: job.type, startedAt: job.startedAt }));
      else sessionStorage.removeItem(activeKey);
    } catch { /* Server-side pending tasks are also recoverable without storage. */ }
  }

  function readTask() {
    try { return JSON.parse(sessionStorage.getItem(activeKey)); }
    catch { return null; }
  }

  function saveDraft(leaving = false) {
    clearTimeout(draftTimer);
    draftTimer = null;
    if (sessionEnded) return;
    api('draft', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: elements.prompt.value }), keepalive: leaving })
      .catch(() => { /* Draft persistence never blocks an image submission. */ });
  }

  function isRetained(entry, now = Date.now()) {
    const created = typeof entry?.createdAt === 'string' ? Date.parse(entry.createdAt) : NaN;
    return Number.isFinite(created) && created <= now + 300000 && created + HISTORY_RETENTION_MS > now;
  }

  function normalizeHistory(entries, now = Date.now()) {
    const seen = new Set();
    return (Array.isArray(entries) ? entries : []).map((entry) => {
      if (!entry || typeof entry.id !== 'string' || !isRetained(entry, now) || seen.has(entry.id)) return null;
      const images = normalizeImages(entry.images);
      if (!images.length) return null;
      seen.add(entry.id);
      return { ...entry, images, prompt: String(entry.prompt || ''), model: String(entry.model || '') };
    }).filter(Boolean).slice(0, 24);
  }

  function calculateEditDimensions(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('无法读取这张图片的有效尺寸。');
    const ratio = width / height;
    if (ratio < 1 / 3 || ratio > 3) throw new Error('图片长宽比需在 1:3 到 3:1 之间，请先裁切后再上传。');
    const pixels = width * height;
    const upscale = pixels < EDIT_MIN_PIXELS;
    const scale = upscale
      ? Math.sqrt(EDIT_MIN_PIXELS / pixels)
      : Math.min(1, EDIT_MAX_SIDE / Math.max(width, height), Math.sqrt(EDIT_MAX_PIXELS / pixels));
    const quantize = (value, roundUp) => Math.max(16, (roundUp ? Math.ceil(value / 16) : Math.floor(value / 16)) * 16);
    let output = { width: quantize(width * scale, upscale), height: quantize(height * scale, upscale) };
    if (output.width * output.height < EDIT_MIN_PIXELS) {
      output = { width: quantize(width * scale, true), height: quantize(height * scale, true) };
    }
    if (output.width > output.height * 3) output.width = quantize(output.height * 3, false);
    if (output.height > output.width * 3) output.height = quantize(output.width * 3, false);
    if (output.width * output.height < EDIT_MIN_PIXELS) {
      if (output.width >= output.height) output.height = quantize(EDIT_MIN_PIXELS / output.width, true);
      else output.width = quantize(EDIT_MIN_PIXELS / output.height, true);
    }
    if (output.width > EDIT_MAX_SIDE || output.height > EDIT_MAX_SIDE || output.width * output.height > EDIT_MAX_PIXELS
      || output.width * output.height < EDIT_MIN_PIXELS || output.width > output.height * 3 || output.height > output.width * 3) {
      throw new Error('图片无法调整到支持的尺寸，请换一张比例相近的图片。');
    }
    return output;
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('图片转换失败，请选择另一张图片后重试。')), 'image/png');
      } catch { reject(new Error('此浏览器无法转换图片，请更新浏览器后重试。')); }
    });
  }

  async function normalizeEditImage(file) {
    if (typeof createImageBitmap !== 'function' || typeof File !== 'function' || typeof Blob !== 'function') {
      throw new Error('此浏览器不支持改图，请更新到较新的 Chrome、Edge 或 Firefox。');
    }
    if (typeof HTMLCanvasElement === 'undefined' || typeof document.createElement('canvas').toBlob !== 'function') {
      throw new Error('此浏览器缺少图片转换功能，请更新浏览器后重试。');
    }
    if (!(file instanceof Blob) || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      throw new Error('请选择 PNG、JPEG 或 WebP 图片。');
    }
    if (!file.size || file.size > EDIT_MAX_SOURCE_BYTES) throw new Error('图片文件需小于 100 MiB。');
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch { throw new Error('无法读取这张图片，请确认文件未损坏后重试。'); }
    try {
      const original = { width: bitmap.width, height: bitmap.height };
      const output = calculateEditDimensions(original.width, original.height);
      let width = output.width; let height = output.height;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      if (!context) throw new Error('此浏览器无法处理图片画布。');
      let blob;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        canvas.width = width; canvas.height = height;
        context.clearRect(0, 0, width, height);
        context.drawImage(bitmap, 0, 0, width, height);
        blob = await canvasToBlob(canvas);
        if (blob.size <= EDIT_MAX_OUTPUT_BYTES) break;
        if (attempt === 2 || width <= 16 || height <= 16) break;
        const scale = Math.max(.65, Math.sqrt(EDIT_MIN_PIXELS / (width * height)), Math.sqrt(EDIT_MAX_OUTPUT_BYTES / blob.size) * .94);
        width = Math.max(16, Math.floor(width * scale / 16) * 16);
        height = Math.max(16, Math.floor(height * scale / 16) * 16);
        if (width * height < EDIT_MIN_PIXELS || (width === canvas.width && height === canvas.height)) break;
      }
      if (!blob || blob.size > EDIT_MAX_OUTPUT_BYTES) throw new Error('转换后的 PNG 仍超过 50 MiB，请换用文件更小或画面更简单的图片。');
      return {
        file: new File([blob], `${file.name.replace(/\.[^.]+$/, '') || 'image'}.png`, { type: 'image/png' }),
        original, output: { width, height }, bytes: blob.size
      };
    } finally { bitmap.close?.(); }
  }

  function editTotalBytes(images = state.editImages) {
    return images.reduce((total, item) => total + item.file.size, 0);
  }

  function validateEditSelection(images) {
    if (!images.length) throw new Error('请先选择至少一张参考图片。');
    if (images.length > EDIT_MAX_IMAGES) throw new Error('每次最多上传 8 张参考图片，请减少后重试。');
    if (editTotalBytes(images) > EDIT_MAX_OUTPUT_BYTES) throw new Error('参考图片转换后的总大小不能超过 50 MiB，请减少图片或缩小源图。');
  }

  function editReferenceIndex(images = state.editImages) {
    return Math.max(0, images.findIndex(({ id }) => id === state.editReferenceId));
  }

  function editFormData(prompt, images = state.editImages) {
    const model = currentModel();
    if (!modelAvailable(model)) throw new Error('当前模型暂不可用，请选择其他图像模型。');
    const size = editOutputSize(images);
    const form = new FormData();
    form.append('prompt', prompt); form.append('size', size); form.append('size_mode', state.editSizeMode); form.append('model', model.id);
    const referenceIndex = editReferenceIndex(images);
    if (state.editSizeMode === 'reference' && referenceIndex > 0) form.append('reference_index', String(referenceIndex + 1));
    images.forEach((item) => form.append('image', item.file, item.file.name));
    return form;
  }

  function fixedEditSize() {
    const selected = state.fields.get('size')?.input.value;
    return normalizedOptions(currentModel()?.sizes).some((option) => option.value === selected) ? selected : '';
  }

  function editOutputSize(images = state.editImages) {
    validateEditSelection(images);
    if (state.editSizeMode === 'reference') {
      const { width, height } = images[editReferenceIndex(images)].output;
      return `${width}x${height}`;
    }
    const size = fixedEditSize();
    if (!size) throw new Error('请先选择可用的固定分辨率。');
    return size;
  }

  function setEditSizeMode(mode) {
    if (state.busy || state.editPreparing || !['reference', 'fixed'].includes(mode)) return;
    state.editSizeMode = mode; elements.editSizeMode.value = mode; updateControls();
  }

  function updateEditOutputDescription() {
    const fixed = state.editSizeMode === 'fixed';
    const referenceIndex = editReferenceIndex();
    const reference = state.editImages[referenceIndex];
    const size = fixed ? fixedEditSize() : reference ? `${reference.output.width}x${reference.output.height}` : '';
    const dimensions = size.replace('x', ' × ');
    elements.referenceGuidance.textContent = fixed
      ? '输出画幅使用所选固定比例，图片为参考。请在描述中说明图 1、图 2 等各自的作用。'
      : '默认按图 1 的比例输出，点击缩略图星标可切换。请在描述中说明图 1、图 2 等各自的作用。';
    elements.editOutputHint.textContent = fixed
      ? `输出画幅使用所选固定比例${size ? `：${dimensions}` : '，请选择分辨率'}。参考图片保持各自比例，不会预先拉伸或裁切。改图固定使用高画质。`
      : (reference ? `按图 ${referenceIndex + 1} 的比例输出，${dimensions}。改图固定使用高画质。` : '请先添加参考图片。改图固定使用高画质。');
    elements.sourceImageSummary.textContent = state.editImages.length
      ? `${state.editImages.length} / ${EDIT_MAX_IMAGES} 张 · 合计 ${(editTotalBytes() / 1048576).toFixed(1)} MiB${size ? ` · 输出 ${dimensions}` : ''}`
      : '';
  }

  function renderEditImages() {
    elements.sourceImageList.replaceChildren();
    const selectedIndex = editReferenceIndex();
    state.editImages.forEach((item, index) => {
      const number = index + 1;
      const selected = index === selectedIndex;
      const card = document.createElement('article'); card.className = `reference-card${selected ? ' is-reference' : ''}`;
      const thumbnail = document.createElement('div'); thumbnail.className = 'reference-thumbnail';
      const image = document.createElement('img'); image.src = item.url; image.alt = '';
      const star = document.createElement('button'); star.type = 'button'; star.className = 'reference-star';
      star.title = `用图 ${number} 的比例`;
      star.setAttribute('aria-label', star.title);
      star.setAttribute('aria-pressed', String(selected));
      star.append(icon('star'));
      star.addEventListener('click', () => selectEditReference(item.id));
      thumbnail.append(image, star);
      const info = document.createElement('div'); info.className = 'reference-card-info';
      const label = document.createElement('strong'); label.textContent = `图 ${number}`;
      const name = document.createElement('span'); name.className = 'reference-name'; name.textContent = item.file.name; name.title = item.file.name;
      const dimensions = document.createElement('span'); dimensions.className = 'reference-dimensions';
      dimensions.textContent = `${item.output.width} × ${item.output.height} · ${(item.file.size / 1048576).toFixed(1)} MiB`;
      dimensions.title = `原图 ${item.original.width} × ${item.original.height}，上传 ${item.output.width} × ${item.output.height}`;
      const actions = document.createElement('div'); actions.className = 'reference-actions';
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'button-text';
      remove.textContent = '移除'; remove.setAttribute('aria-label', `移除图 ${number}`);
      remove.addEventListener('click', () => removeEditImage(item.id)); actions.append(remove);
      info.append(label, name, dimensions, actions); card.append(thumbnail, info); elements.sourceImageList.append(card);
    });
    const count = state.editImages.length;
    elements.editImageEmpty.hidden = count > 0; elements.editImagePreview.hidden = count === 0;
    updateControls();
  }

  async function addEditImages(files) {
    if (state.busy || state.editPreparing || !files.length) return;
    if (state.editImages.length + files.length > EDIT_MAX_IMAGES) {
      notify('每次最多上传 8 张参考图片，请减少选择数量。'); return;
    }
    const version = ++state.editSelectionVersion;
    state.editPreparing = true; updateControls(); clearMessage();
    try {
      const additions = [];
      for (const file of files) {
        const normalized = await normalizeEditImage(file);
        if (version !== state.editSelectionVersion) return;
        additions.push(normalized);
        validateEditSelection([...state.editImages, ...additions]);
      }
      const created = [];
      try {
        for (const item of additions) created.push({ ...item, id: ++state.editImageId, url: URL.createObjectURL(item.file) });
      } catch (error) {
        created.forEach((item) => URL.revokeObjectURL(item.url)); throw error;
      }
      state.editImages.push(...created); renderEditImages();
    } catch (error) {
      if (version === state.editSelectionVersion) notify(error.message);
    } finally {
      if (version === state.editSelectionVersion) { state.editPreparing = false; updateControls(); }
    }
  }

  function removeEditImage(id) {
    if (state.busy || state.editPreparing) return;
    const removed = state.editImages.find((item) => item.id === id);
    if (!removed) return;
    state.editImages = state.editImages.filter((item) => item.id !== id);
    if (state.editReferenceId === id) state.editReferenceId = null;
    URL.revokeObjectURL(removed.url); renderEditImages();
  }

  function selectEditReference(id) {
    if (state.busy || state.editPreparing) return;
    const index = state.editImages.findIndex((item) => item.id === id);
    if (index < 0 || index === editReferenceIndex()) return;
    state.editReferenceId = id;
    renderEditImages();
    elements.sourceImageList.children[index].querySelector('button.reference-star')?.focus({ preventScroll: true });
  }

  function clearEditImages() {
    if (state.busy || state.editPreparing) return;
    state.editSelectionVersion += 1;
    state.editImages.forEach((item) => URL.revokeObjectURL(item.url));
    state.editImages = []; state.editReferenceId = null;
    elements.sourceImageInput.value = ''; renderEditImages();
  }

  function setMode(mode) {
    if (state.busy || state.editPreparing || !['generate', 'edit'].includes(mode)) return;
    state.mode = mode;
    const editing = mode === 'edit';
    if (!editing) { state.editSizeMode = 'reference'; elements.editSizeMode.value = 'reference'; }
    elements.generateModeButton.setAttribute('aria-pressed', String(!editing));
    elements.editModeButton.setAttribute('aria-pressed', String(editing));
    elements.editImageSection.hidden = !editing;
    elements.generateButton.querySelector('span').textContent = editing ? '提交改图' : '生成图片';
    updateControls();
  }

  function clearCurrentResult() {
    state.current = null; state.imageIndex = 0;
    [elements.resultImage, elements.dialogImage].forEach((image) => { image.removeAttribute('src'); image.alt = ''; });
    [elements.downloadButton, elements.dialogDownload].forEach((anchor) => { anchor.removeAttribute('href'); anchor.removeAttribute('download'); });
    elements.resultThumbnails.replaceChildren(); elements.resultThumbnails.hidden = true;
    elements.resultPrompt.textContent = ''; elements.resultCaption.textContent = '';
    if (elements.imageDialog.open) elements.imageDialog.close();
    if (!state.busy) { elements.resultMeta.textContent = '作品已超过 7 天保留期限'; showCanvas('empty'); }
    updateControls();
  }

  async function refreshHistory(initial = false) {
    if (sessionEnded) return;
    const version = ++historyVersion;
    if (state.current && !isRetained(state.current)) clearCurrentResult();
    try {
      const data = await api('history');
      if (sessionEnded || version !== historyVersion) return;
      const entries = normalizeHistory(data.history);
      const changed = JSON.stringify(entries) !== JSON.stringify(state.history);
      state.history = entries;
      if (initial || changed) renderHistory();
      return data;
    } catch (error) {
      state.history = normalizeHistory(state.history);
      renderHistory();
      if (initial) notify(error.message);
    }
  }

  function safeMessage(value, fallback = '暂时没有完成，请稍后重试。') {
    if (typeof value !== 'string' || !value.trim()) return fallback;
    return value.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[已隐藏]').replace(/gpt-\d+(?:\.\d+)?-(?:sol|astra|luna|terra)/gi, '提示词优化服务').slice(0, 260);
  }

  function notify(message, type = 'error') {
    elements.messageBox.textContent = safeMessage(message);
    elements.messageBox.className = `message-box${type === 'success' ? ' is-success' : type === 'info' ? ' is-info' : ''}`;
    elements.messageBox.hidden = false;
  }

  function clearMessage() {
    elements.messageBox.hidden = true;
    elements.messageBox.textContent = '';
  }

  async function api(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const target = new URL(path, API_BASE);
      target.searchParams.set('scope', scope);
      const response = await fetch(target, {
        credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
        ...options, headers: { Accept: 'application/json', 'X-Requested-With': 'ImageStudio', ...options.headers, ...selectionHeaders() }
      });
      const contentType = response.headers.get('content-type') || '';
      let body;
      if (contentType.includes('application/json')) body = await response.json();
      else throw new Error('服务暂时没有响应，请稍后重试。');
      if (response.status === 401 || (response.status === 409 && body?.error?.code === 'ACCOUNT_CHANGED')) {
        sessionEnded = true;
        clearTimeout(draftTimer);
        clearInterval(state.timer);
        state.pollVersion++;
        document.body.replaceChildren();
        window.location.replace(APP_BASE.href);
        throw new Error('工作台登录状态已变化，请重新打开工作室。');
      }
      if (!response.ok) {
        const message = typeof body.error === 'string' ? body.error : body.error?.message || body.message;
        const error = new Error(safeMessage(message, `请求未完成（${response.status}），请稍后重试。`));
        error.httpStatus = response.status;
        throw error;
      }
      return body;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('连接等待较久，请稍后重试。');
      if (error instanceof TypeError) throw new Error('网络连接暂时中断，请检查连接后重试。');
      throw error;
    } finally { clearTimeout(timeout); }
  }

  function setConnection(status, text) {
    elements.connectionStatus.className = `connection-status${status === 'loading' ? ' is-loading' : status === 'error' ? ' is-error' : ''}`;
    const dot = document.createElement('span'); dot.className = 'status-dot';
    const label = document.createElement('span'); label.textContent = text;
    elements.connectionStatus.replaceChildren(dot, label);
  }

  function currentModel() { return state.models.find((model) => model.id === elements.modelSelect.value); }

  function modelAvailable(model) { return Boolean(model) && !['unavailable', 'failed', 'offline'].includes(model.status); }

  function updateControls() {
    const busy = Boolean(state.busy) || state.editPreparing;
    const hasPrompt = Boolean(elements.prompt.value.trim());
    const editing = state.mode === 'edit';
    const fixed = state.editSizeMode === 'fixed';
    elements.generateButton.disabled = busy || state.catalogLoading || !hasPrompt || !modelAvailable(currentModel()) || (editing && (!state.editImages.length || (fixed && !fixedEditSize())));
    elements.optimizeButton.disabled = busy || !hasPrompt;
    elements.modelSelect.disabled = busy || state.catalogLoading || state.models.length === 0;
    elements.prompt.readOnly = state.busy === 'optimize';
    elements.undoButton.disabled = busy;
    elements.generateModeButton.disabled = busy; elements.editModeButton.disabled = busy;
    elements.sourceImageInput.disabled = busy;
    elements.chooseImageButton.disabled = busy;
    elements.addSourceImagesButton.disabled = busy || state.editImages.length >= EDIT_MAX_IMAGES;
    elements.clearSourceImagesButton.disabled = busy;
    elements.sourceImageList.querySelectorAll('button').forEach((button) => { button.disabled = busy; });
    elements.addSourceImagesButton.textContent = state.editPreparing ? '正在处理图片…' : '继续添加';
    elements.editSizeSettings.hidden = !editing; elements.editSizeMode.disabled = busy;
    for (const [key, field] of state.fields) {
      field.input.disabled = busy || (editing && (key !== 'size' || !fixed));
      field.element.hidden = editing && (key !== 'size' || !fixed);
    }
    elements.automaticParameters.hidden = editing || state.fields.size > 0;
    elements.advancedSettings.hidden = editing || elements.advancedParameters.childElementCount === 0;
    updateEditOutputDescription();
    elements.reuseButton.disabled = busy;
    elements.clearHistoryButton.disabled = busy;
    elements.optimizeButton.replaceChildren(state.busy === 'optimize' ? spinner() : icon('spark'), textSpan(state.busy === 'optimize' ? '正在优化' : '优化提示词'));
    const imageBusy = ['generate', 'edit'].includes(state.busy);
    const imageLabel = state.busy === 'edit' ? '正在改图' : state.busy === 'generate' ? '正在生成图片' : editing ? '提交改图' : '生成图片';
    elements.generateButton.replaceChildren(imageBusy ? spinner() : icon('spark'), textSpan(imageBusy && state.paused ? '等待恢复连接' : imageLabel));
    const arrow = icon('arrow'); arrow.classList.add('generate-arrow');
    if (!imageBusy) elements.generateButton.append(arrow);
    document.querySelectorAll('.inspiration-chip').forEach((button) => { button.disabled = busy; });
  }

  function spinner() { const element = document.createElement('span'); element.className = 'spinner'; element.setAttribute('aria-hidden', 'true'); return element; }
  function textSpan(text) { const element = document.createElement('span'); element.textContent = text; return element; }

  function updatePrompt(save = true) {
    elements.promptCount.textContent = `${elements.prompt.value.length.toLocaleString('en-US')} / 10,000`;
    if (save) {
      clearTimeout(draftTimer);
      draftTimer = setTimeout(saveDraft, 600);
    }
    updateControls();
  }

  function normalizedOptions(values) {
    return (Array.isArray(values) ? values : []).map((option) => {
      if (typeof option === 'string' || typeof option === 'number') return { value: String(option), label: String(option) };
      if (option && option.value !== undefined) return { value: String(option.value), label: String(option.label ?? option.value) };
      return null;
    }).filter(Boolean);
  }

  function fieldDescriptor(key, label, options, defaultValue, target) {
    const choices = normalizedOptions(options);
    if (!choices.length) return;
    const field = document.createElement('div'); field.className = 'parameter-field';
    const id = `parameter-${key}`;
    const heading = document.createElement('label'); heading.className = 'parameter-label'; heading.htmlFor = id; heading.textContent = label;
    const wrap = document.createElement('div'); wrap.className = 'select-wrap';
    const select = document.createElement('select'); select.id = id; select.name = key;
    choices.forEach(({ value, label: optionLabel }) => { const option = document.createElement('option'); option.value = value; option.textContent = optionLabel; select.append(option); });
    select.value = defaultValue !== undefined && choices.some((option) => option.value === String(defaultValue)) ? String(defaultValue) : choices[0].value;
    select.addEventListener('change', updateControls);
    const chevron = icon('chevron'); chevron.classList.add('select-chevron');
    wrap.append(select, chevron); field.append(heading, wrap); target.append(field);
    state.fields.set(key, { input: select, type: 'select', element: field });
  }

  function customDescriptor(control, target) {
    if (!control || !/^[a-z][a-z0-9_]{0,40}$/.test(control.key || '') || state.fields.has(control.key)) return;
    if (control.type === 'select') {
      fieldDescriptor(control.key, control.label || control.key, control.options, control.default, target);
      return;
    }
    if (!['range', 'number'].includes(control.type)) return;
    const field = document.createElement('div'); field.className = `parameter-field${control.type === 'range' ? ' is-full' : ''}`;
    const label = document.createElement('label'); label.className = 'parameter-label'; label.htmlFor = `parameter-${control.key}`; label.textContent = String(control.label || control.key);
    const input = document.createElement('input'); input.type = control.type; input.id = label.htmlFor; input.name = control.key;
    ['min', 'max', 'step'].forEach((attribute) => { if (Number.isFinite(Number(control[attribute]))) input.setAttribute(attribute, String(control[attribute])); });
    if (control.default !== undefined) input.value = String(control.default);
    else if (control.min !== undefined) input.value = String(control.min);
    field.append(label);
    if (control.type === 'range') {
      const row = document.createElement('div'); row.className = 'range-row';
      const output = document.createElement('output'); output.htmlFor = input.id; output.textContent = input.value;
      input.addEventListener('input', () => { output.textContent = input.value; });
      row.append(input, output); field.append(row);
    } else { input.className = 'parameter-number'; field.append(input); }
    if (control.description) { const hint = document.createElement('p'); hint.className = 'parameter-hint'; hint.textContent = safeMessage(control.description, ''); field.append(hint); }
    target.append(field);
    state.fields.set(control.key, { input, type: control.type, element: field });
  }

  function renderParameters() {
    const previous = new Map([...state.fields].map(([key, field]) => [key, field.input.value]));
    state.fields.clear(); elements.primaryParameters.replaceChildren(); elements.advancedParameters.replaceChildren();
    const model = currentModel();
    if (model) {
      const defaults = model.defaults || {};
      fieldDescriptor('size', '分辨率', model.sizes, defaults.size, elements.primaryParameters);
      fieldDescriptor('quality', '画质', model.qualities, defaults.quality, elements.primaryParameters);
      fieldDescriptor('output_format', '图片格式', model.formats, defaults.output_format, elements.advancedParameters);
      fieldDescriptor('background', '背景', model.backgrounds, defaults.background, elements.advancedParameters);
      (Array.isArray(model.controls) ? model.controls : []).forEach((control) => customDescriptor(control, elements.advancedParameters));
      for (const [key, field] of state.fields) {
        const value = previous.get(key);
        if (field.type === 'select' && value !== undefined && [...field.input.options].some((option) => option.value === value)) field.input.value = value;
      }
    }
    elements.automaticParameters.hidden = state.fields.size > 0;
    elements.advancedSettings.hidden = elements.advancedParameters.childElementCount === 0;
    if (elements.primaryParameters.childElementCount === 1) elements.primaryParameters.firstElementChild.classList.add('is-full');
    if (model && !modelAvailable(model)) elements.modelHint.textContent = '当前渠道暂不可用，请选择其他模型或刷新列表。';
    else if (model?.id === 'gpt-image-2.6') elements.modelHint.textContent = '可在描述中要求动图；动图的实际尺寸以返回结果为准。';
    else elements.modelHint.textContent = model ? `已选择 ${model.id}，画面设置可在下方调整。` : '暂时没有获取到可用的图像模型。';
    updateControls();
  }

  async function loadCatalog(refresh = false) {
    if (state.catalogLoading) return;
    state.catalogLoading = true; state.catalogFailed = false;
    elements.refreshModelsButton.classList.add('is-spinning');
    elements.refreshModelsButton.disabled = true;
    if (!state.models.length) setConnection('loading', '正在连接');
    updateControls();
    try {
      const catalog = await api(`catalog${refresh ? '?refresh=1' : ''}`);
      const previous = state.activeJob?.payload?.model || elements.modelSelect.value;
      state.catalog = catalog;
      state.models = (Array.isArray(catalog.models) ? catalog.models : []).filter((model) => model && typeof model.id === 'string');
      elements.modelSelect.replaceChildren();
      if (!state.models.length) { const option = document.createElement('option'); option.value = ''; option.textContent = '暂无图像模型'; elements.modelSelect.append(option); }
      state.models.forEach((model) => { const option = document.createElement('option'); option.value = model.id; option.disabled = !modelAvailable(model); option.textContent = `${model.id}${option.disabled ? ' · 暂不可用' : ''}`; elements.modelSelect.append(option); });
      const available = state.models.filter(modelAvailable);
      elements.modelSelect.value = available.find((model) => model.id === previous)?.id
        || available.find((model) => model.id === catalog.defaultModel)?.id || available[0]?.id || '';
      if (catalog.notice) { elements.catalogNotice.textContent = safeMessage(catalog.notice); elements.catalogNotice.className = 'inline-notice'; elements.catalogNotice.hidden = false; }
      else elements.catalogNotice.hidden = true;
      setConnection(available.length ? 'ready' : 'error', available.length ? '服务已连接' : '暂无可用模型');
      renderParameters();
    } catch (error) {
      state.catalogFailed = true;
      setConnection('error', '连接待恢复');
      if (!state.models.length) { elements.modelSelect.replaceChildren(); const option = document.createElement('option'); option.value = ''; option.textContent = '获取模型失败，请刷新重试'; elements.modelSelect.append(option); }
      elements.catalogNotice.textContent = safeMessage(error.message, '暂时无法获取模型，请点击右侧刷新按钮重试。');
      elements.catalogNotice.className = 'inline-notice is-error'; elements.catalogNotice.hidden = false;
    } finally {
      state.catalogLoading = false;
      elements.refreshModelsButton.classList.remove('is-spinning'); elements.refreshModelsButton.disabled = false;
      updateControls();
    }
  }

  function showCanvas(view) {
    elements.emptyState.hidden = view !== 'empty'; elements.taskState.hidden = view !== 'task'; elements.resultState.hidden = view !== 'result';
    const result = view === 'result' && Boolean(state.current);
    elements.downloadButton.hidden = !result; elements.expandButton.hidden = !result; elements.reuseButton.hidden = !result;
  }

  function elapsedLabel() {
    if (!state.activeJob) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - state.activeJob.startedAt) / 1000));
    elements.taskElapsed.textContent = elapsed < 60 ? `已等待 ${elapsed} 秒` : `已等待 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`;
  }

  function showTask(job, resumed = false) {
    state.activeJob = job; state.busy = job.type; state.paused = false;
    elements.taskState.classList.remove('is-paused'); elements.resumeTaskButton.hidden = true;
    elements.taskEyebrow.textContent = job.type === 'optimize' ? 'REFINING YOUR IMAGINATION' : 'MAKING ROOM FOR YOUR IDEA';
    elements.taskTitle.textContent = job.type === 'optimize' ? '正在打磨提示词' : job.type === 'edit' ? '正在修改画面' : '正在生成画面';
    elements.taskDescription.textContent = resumed ? '已恢复上一次任务，正在获取最新进度。' : job.type === 'optimize' ? '为你的想法补充构图、光线与画面细节。' : job.type === 'edit' ? '正在根据提示词修改所选图片。' : '模型正在创作，复杂的画面可能需要更长时间。';
    elements.resultMeta.textContent = job.type === 'optimize' ? '让想法更清晰' : (job.payload?.model || (job.type === 'edit' ? '图片修改中' : '正在创作'));
    showCanvas('task'); clearMessage(); updateControls(); elapsedLabel();
    clearInterval(state.timer); state.timer = setInterval(elapsedLabel, 1000);
    rememberTask(job);
    if (['generate', 'edit'].includes(job.type) && !resumed && window.matchMedia('(max-width: 700px)').matches) {
      const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
      requestAnimationFrame(() => $('canvas').scrollIntoView({ behavior, block: 'start' }));
    }
  }

  function finishTask() {
    state.activeJob = null; state.busy = null; state.paused = false;
    clearInterval(state.timer); state.timer = null;
    rememberTask(null); updateControls();
  }

  async function startJob(type, payload) {
    if (state.busy) return;
    const pending = { id: null, type, payload, startedAt: Date.now() };
    state.busy = type; updateControls(); clearMessage();
    try {
      let options;
      if (type === 'edit') {
        options = { method: 'POST', body: editFormData(payload.prompt) };
      } else {
        options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
      }
      const response = await api(type, options);
      if (typeof response.id !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(response.id)) throw new Error('任务未能创建，请稍后重试。');
      pending.id = response.id; showTask(pending);
      await watchJob(pending);
    } catch (error) {
      finishTask(); showCanvas(state.current ? 'result' : 'empty');
      notify(error.message);
      if (['generate', 'edit'].includes(type)) elements.resultMeta.textContent = state.current ? summaryText(state.current) : '这次没有完成，再试一次吧';
    }
  }

  async function watchJob(job) {
    const version = ++state.pollVersion;
    let failures = 0;
    while (state.activeJob?.id === job.id && state.pollVersion === version) {
      try {
        const data = await api(`jobs/${encodeURIComponent(job.id)}`);
        failures = 0;
        if (data.status === 'succeeded' || data.status === 'completed') {
          const result = data.result || {};
          const imageJob = ['generate', 'edit'].includes(job.type);
          const images = imageJob ? normalizeImages(result.images) : null;
          if (job.type === 'optimize' && (typeof result.prompt !== 'string' || !result.prompt.trim())) {
            const error = new Error('优化结果暂时为空，请稍后重试。'); error.terminal = true; throw error;
          }
          if (imageJob && !images.length) {
            const error = new Error('图片尚未保存成功，请稍后重试。'); error.terminal = true; throw error;
          }
          finishTask();
          if (job.type === 'optimize') {
            state.previousPrompt = job.payload?.prompt ?? elements.prompt.value;
            elements.prompt.value = result.prompt.slice(0, 10000);
            elements.undoButton.hidden = false; elements.optimizeHint.hidden = true;
            updatePrompt(); showCanvas(state.current ? 'result' : 'empty');
            elements.resultMeta.textContent = state.current ? summaryText(state.current) : '提示词已就绪，开始创作吧';
            notify('提示词已优化。你可以继续调整，或直接生成图片。', 'success');
          } else if (imageJob) {
            const entry = {
              id: job.id, images, model: String(result.model || job.payload?.model || ''), prompt: String(result.prompt || job.payload?.prompt || ''),
              createdAt: result.createdAt || data.createdAt || new Date().toISOString(),
              type: job.type,
              referenceCount: job.type === 'edit' ? Math.max(1, Math.min(EDIT_MAX_IMAGES, Number(result.referenceCount || job.payload?.referenceCount) || 1)) : undefined,
              settings: { ...(job.payload || {}), ...(result.size ? { size: result.size } : {}), ...(result.quality ? { quality: result.quality } : {}) }
            };
            historyVersion++;
            state.history = normalizeHistory([entry, ...state.history]);
            displayResult(entry);
          }
          updateControls(); return;
        }
        if (data.status === 'failed' || data.status === 'cancelled') {
          const message = typeof data.error === 'string' ? data.error : data.error?.message;
          const error = new Error(safeMessage(message, ['generate', 'edit'].includes(job.type) ? '这次图片任务没有完成，请调整描述或稍后重试。' : '暂时未能优化提示词，请稍后重试。'));
          error.terminal = true; throw error;
        }
        if (data.status === 'queued') {
          elements.taskTitle.textContent = job.type === 'optimize' ? '提示词优化正在排队' : '画面正在排队';
          elements.taskDescription.textContent = '任务已收到，轮到后会自动开始，无需重复提交。';
        } else {
          elements.taskTitle.textContent = job.type === 'optimize' ? '正在打磨提示词' : '正在生成画面';
          elements.taskDescription.textContent = job.type === 'optimize' ? '为你的想法补充构图、光线与画面细节。' : '模型正在创作，复杂的画面可能需要更长时间。';
        }
      } catch (error) {
        if (error.terminal || [400, 401, 403, 404, 410].includes(error.httpStatus)) {
          finishTask(); showCanvas(state.current ? 'result' : 'empty'); notify(error.message); return;
        }
        failures += 1;
        if (failures >= 5) {
          state.paused = true; elements.taskState.classList.add('is-paused');
          elements.taskTitle.textContent = '连接暂时中断';
          elements.taskDescription.textContent = '任务可能仍在处理中。恢复连接后继续查看，不会重复提交。';
          elements.resumeTaskButton.hidden = false; updateControls(); return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, failures ? Math.min(5000, failures * 1500) : 1500));
    }
  }

  function safeImageUrl(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value, APP_BASE);
      if (url.origin !== APP_BASE.origin || !['https:', 'http:'].includes(url.protocol) || !url.pathname.startsWith(`${APP_BASE.pathname}media/`)) return null;
      return url.href;
    } catch { return null; }
  }

  function normalizeImages(images) {
    return (Array.isArray(images) ? images : []).map((image) => {
      const value = typeof image === 'string' ? { url: image } : image;
      const url = safeImageUrl(value?.url);
      if (!url) return null;
      const positiveInteger = (number) => Number.isSafeInteger(number) && number > 0 ? number : undefined;
      const frameCount = positiveInteger(value.frameCount);
      return {
        url, width: positiveInteger(value.width), height: positiveInteger(value.height), format: value.format,
        animated: value.animated === true || frameCount > 1, frameCount,
        durationMs: Number.isFinite(value.durationMs) && value.durationMs >= 0 ? value.durationMs : undefined
      };
    }).filter(Boolean);
  }

  function imageSummary(image) {
    if (!image) return '';
    const format = image.format === 'png' && image.animated ? 'APNG' : String(image.format || '').toUpperCase();
    const details = [image.animated ? `${format ? `${format} ` : ''}动图` : '', image.width && image.height ? `${image.width} × ${image.height}` : ''];
    if (image.animated && image.frameCount > 1) details.push(`${image.frameCount} 帧`);
    if (image.animated && image.durationMs > 0) details.push(`${Number((image.durationMs / 1000).toFixed(2))} 秒`);
    return details.filter(Boolean).join(' · ');
  }

  function summaryText(entry, image = entry.images?.[0]) {
    const details = [entry.type === 'edit' ? `改图 · ${entry.referenceCount || 1} 张参考` : '', entry.model, imageSummary(image), entry.settings?.quality].filter((value) => value && value !== 'auto');
    return details.join(' · ');
  }

  function setDownload(image, id) {
    const url = new URL(image.url); url.searchParams.set('download', '1');
    const name = `frame-${String(id).slice(0, 12)}.${image.format === 'jpeg' ? 'jpg' : image.format || url.pathname.split('.').pop() || 'png'}`;
    [elements.downloadButton, elements.dialogDownload].forEach((anchor) => { anchor.href = url.href; anchor.download = name; });
  }

  function selectImage(index) {
    if (!state.current || !state.current.images[index]) return;
    state.imageIndex = index; const image = state.current.images[index];
    elements.resultImage.src = image.url; elements.resultImage.alt = state.current.prompt.slice(0, 180) || '生成的图片';
    elements.dialogImage.src = image.url; elements.dialogImage.alt = elements.resultImage.alt;
    elements.resultMeta.textContent = summaryText(state.current, image) || '你的创作已完成';
    elements.resultMeta.title = elements.resultMeta.textContent;
    let date = '';
    try { const parsed = new Date(state.current.createdAt); if (!Number.isNaN(parsed.getTime())) date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(parsed); } catch { /* Optional date. */ }
    const caption = state.current.type === 'edit' ? `图片已修改 · ${state.current.referenceCount || 1} 张参考` : '画面已生成';
    elements.resultCaption.textContent = [caption, imageSummary(image), date].filter(Boolean).join(' · ');
    setDownload(image, state.current.id);
    [...elements.resultThumbnails.children].forEach((button, i) => { button.classList.toggle('is-selected', i === index); button.setAttribute('aria-pressed', String(i === index)); });
  }

  function displayResult(entry) {
    if (state.busy) return;
    if (!isRetained(entry)) { refreshHistory(); notify('这张作品已超过 7 天保留期限，请重新生成或查看其他作品。', 'info'); return; }
    state.current = entry; state.imageIndex = 0;
    elements.resultPrompt.textContent = entry.prompt;
    elements.resultThumbnails.replaceChildren();
    entry.images.forEach((image, index) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'result-thumbnail'; button.setAttribute('aria-label', `查看第 ${index + 1} 张图片`);
      const thumbnail = document.createElement('img'); thumbnail.src = image.url; thumbnail.alt = ''; thumbnail.loading = 'lazy';
      button.append(thumbnail); button.addEventListener('click', () => selectImage(index)); elements.resultThumbnails.append(button);
    });
    elements.resultThumbnails.hidden = entry.images.length < 2;
    selectImage(0); showCanvas('result'); renderHistory(); updateControls();
  }

  function renderHistory() {
    elements.historyCount.textContent = String(state.history.length);
    elements.historyEmpty.hidden = state.history.length > 0;
    elements.clearHistoryButton.hidden = state.history.length === 0;
    elements.historyList.replaceChildren();
    state.history.forEach((entry) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = `history-card${state.current?.id === entry.id ? ' is-selected' : ''}`;
      button.title = entry.prompt || entry.model; button.setAttribute('aria-label', `查看作品：${(entry.prompt || entry.model).slice(0, 80)}`); button.setAttribute('aria-pressed', String(state.current?.id === entry.id));
      const image = document.createElement('img'); image.src = entry.images[0].url; image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
      const caption = document.createElement('span'); caption.textContent = `${entry.images[0].animated ? '动图 · ' : ''}${entry.type === 'edit' ? `改图 · ${entry.referenceCount || 1} 张参考` : entry.model}`;
      button.append(image, caption);
      button.addEventListener('click', () => { if (state.busy) { notify('当前任务仍在处理中，完成后可查看历史作品。', 'info'); return; } clearMessage(); displayResult(entry); });
      elements.historyList.append(button);
    });
  }

  function reuseSettings() {
    if (!state.current || state.busy) return;
    if (!isRetained(state.current)) { refreshHistory(); return; }
    elements.prompt.value = state.current.prompt.slice(0, 10000);
    const requestedModel = state.models.find((model) => model.id === state.current.model);
    const restoredModel = modelAvailable(requestedModel);
    if (restoredModel) elements.modelSelect.value = requestedModel.id;
    renderParameters();
    for (const [key, field] of state.fields) {
      const value = state.current.settings?.[key];
      if (value === undefined) continue;
      if (field.type === 'select' && ![...field.input.options].some((option) => option.value === String(value))) continue;
      field.input.value = String(value); field.input.dispatchEvent(new Event('input'));
    }
    updatePrompt(); notify(restoredModel ? '已填入这张作品的提示词、模型与可用设置。' : '已填入提示词与可用设置。原作品模型暂不可用，保留当前模型。', 'info'); elements.prompt.focus();
    if (window.matchMedia('(max-width: 700px)').matches) elements.prompt.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function openImage() {
    if (!state.current) return;
    if (!isRetained(state.current)) { refreshHistory(); return; }
    if (typeof elements.imageDialog.showModal === 'function') elements.imageDialog.showModal();
    else window.open(elements.resultImage.src, '_blank', 'noopener,noreferrer');
  }

  elements.prompt.addEventListener('input', () => { elements.undoButton.hidden = state.previousPrompt === null; updatePrompt(); });
  elements.generateModeButton.addEventListener('click', () => setMode('generate'));
  elements.editModeButton.addEventListener('click', () => setMode('edit'));
  elements.editSizeMode.addEventListener('change', () => setEditSizeMode(elements.editSizeMode.value));
  elements.chooseImageButton.addEventListener('click', () => elements.sourceImageInput.click());
  elements.addSourceImagesButton.addEventListener('click', () => elements.sourceImageInput.click());
  elements.clearSourceImagesButton.addEventListener('click', clearEditImages);
  elements.sourceImageInput.addEventListener('change', async () => {
    const files = Array.from(elements.sourceImageInput.files || []);
    elements.sourceImageInput.value = '';
    await addEditImages(files);
  });
  elements.editImagePicker.addEventListener('paste', async (event) => {
    const clipboard = event.clipboardData;
    if (state.mode !== 'edit' || !clipboard) return;
    const files = [...clipboard.files].filter((file) => file.type.startsWith('image/'));
    if (!files.length) {
      for (const item of clipboard.items) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    await addEditImages(files);
  });
  elements.modelSelect.addEventListener('change', renderParameters);
  elements.refreshModelsButton.addEventListener('click', () => loadCatalog(true));
  elements.optimizeButton.addEventListener('click', () => { if (elements.prompt.value.trim()) startJob('optimize', { prompt: elements.prompt.value.trim() }); });
  elements.undoButton.addEventListener('click', () => {
    if (state.previousPrompt === null || state.busy) return;
    elements.prompt.value = state.previousPrompt; state.previousPrompt = null;
    elements.undoButton.hidden = true; elements.optimizeHint.hidden = false; updatePrompt(); clearMessage();
  });
  document.querySelectorAll('.inspiration-chip').forEach((button) => button.addEventListener('click', () => {
    if (state.busy) return;
    elements.prompt.value = examples[button.dataset.example] || '';
    updatePrompt(); clearMessage(); elements.prompt.focus();
  }));
  elements.generationForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.busy || state.editPreparing || state.catalogLoading || !modelAvailable(currentModel()) || !elements.prompt.value.trim()) return;
    if (state.mode === 'edit') {
      let size;
      try { size = editOutputSize(); } catch (error) { notify(error.message); return; }
      startJob('edit', { prompt: elements.prompt.value.trim(), model: elements.modelSelect.value, size, size_mode: state.editSizeMode, referenceCount: state.editImages.length });
      return;
    }
    const payload = { prompt: elements.prompt.value.trim(), model: elements.modelSelect.value };
    for (const [key, { input, type }] of state.fields) {
      if (input.value !== '') payload[key] = ['range', 'number'].includes(type) ? Number(input.value) : input.value;
    }
    startJob('generate', payload);
  });
  elements.resumeTaskButton.addEventListener('click', () => { if (state.activeJob) { state.paused = false; elements.taskState.classList.remove('is-paused'); elements.resumeTaskButton.hidden = true; elements.taskTitle.textContent = '正在恢复连接'; updateControls(); watchJob(state.activeJob); } });
  elements.reuseButton.addEventListener('click', reuseSettings);
  elements.expandButton.addEventListener('click', openImage);
  elements.imageExpandButton.addEventListener('click', openImage);
  elements.resultImage.addEventListener('error', () => { if (state.current && !state.busy) notify('图片暂时无法加载，可能已过期。你可以复用提示词重新创作。', 'info'); });
  elements.imageDialog.addEventListener('click', (event) => { if (event.target === elements.imageDialog) { const rect = elements.imageDialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) elements.imageDialog.close(); } });
  elements.clearHistoryButton.addEventListener('click', async () => {
    if (state.busy || !window.confirm('清空当前账号在所有设备上的最近创作记录？画布上的原图仍可下载。')) return;
    elements.clearHistoryButton.disabled = true;
    try {
      await api('history/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      historyVersion++;
      state.history = [];
      renderHistory();
    } catch (error) { notify(error.message); }
    finally { elements.clearHistoryButton.disabled = false; }
  });

  async function restore() {
    const catalog = loadCatalog();
    const data = await refreshHistory(true);
    if (sessionEnded) return;
    if (typeof data?.draft === 'string' && !draftTimer && !elements.prompt.value) {
      elements.prompt.value = data.draft.slice(0, 10000);
    }
    updatePrompt(false);
    if (state.history.length) displayResult(state.history[0]);
    const pointer = readTask();
    const pending = Array.isArray(data?.pending) ? data.pending : [];
    const active = pending.find((job) => job.id === pointer?.id) || pointer || pending[0];
    await catalog;
    if (active && !state.busy && typeof active.id === 'string' && /^[0-9a-f]{32}$/.test(active.id)
        && ['generate', 'edit', 'optimize'].includes(active.type)) {
      active.startedAt = Number.isFinite(active.startedAt) ? active.startedAt : Date.parse(active.createdAt) || Date.now();
      if (active.payload?.model && state.models.some((model) => model.id === active.payload.model)) {
        elements.modelSelect.value = active.payload.model;
        renderParameters();
      }
      if (active.type === 'edit') setMode('edit');
      showTask(active, true);
      watchJob(active);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshHistory();
    else if (draftTimer) saveDraft(true);
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.replace(APP_BASE.href);
  });
  window.addEventListener('pagehide', (event) => {
    if (draftTimer) saveDraft(true);
    if (event.persisted) document.body.hidden = true;
    state.editImages.forEach((item) => URL.revokeObjectURL(item.url));
  });
  setInterval(() => { if (!document.hidden) refreshHistory(); }, 60000);
  restore();
})();
