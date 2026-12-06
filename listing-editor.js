import {
  inspectPhoto, inspectPngMetadata, MAX_PHOTO_BYTES, MAX_PHOTO_DIMENSION, MAX_PHOTO_PIXELS, PhotoValidationError
} from './listing-photo-format.mjs';

const validationMessages = new Map([
  ['invalid_photo', 'editor.invalidPhoto'],
  ['photo_too_large', 'editor.photoTooLarge'],
  ['photo_dimensions', 'editor.photoDimensions'],
  ['photo_format_mismatch', 'editor.photoFormatMismatch']
]);

class PhotoUploadError extends Error {
  constructor(messageKey) {
    super('Could not confirm a verified photo upload');
    this.messageKey = messageKey;
  }
}

async function validatePhoto(file) {
  if (file.size > MAX_PHOTO_BYTES) throw new PhotoValidationError('photo_too_large');
  if (!file.size) throw new PhotoValidationError('invalid_photo');
  const suffix = /\.(jpe?g|png|webp)$/i.exec(file.name)?.[1].toLowerCase();
  if (!suffix) throw new PhotoValidationError('photo_format_mismatch');
  const extension = suffix === 'jpeg' ? 'jpg' : suffix;
  const bytes = await file.arrayBuffer();
  const photoBytes = new Uint8Array(bytes);
  const { mimeType } = inspectPhoto(photoBytes, extension, file.type);
  if (extension === 'png') await inspectPngMetadata(photoBytes);

  // The format/dimension check runs before asking the browser to allocate its bitmap.
  let width, height;
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      try { ({ width, height } = bitmap); } finally { bitmap.close(); }
    } else {
      const image = new Image();
      const url = URL.createObjectURL(file);
      try {
        image.src = url;
        await image.decode();
        ({ naturalWidth: width, naturalHeight: height } = image);
      } finally { URL.revokeObjectURL(url); }
    }
  } catch {
    throw new PhotoValidationError('invalid_photo');
  }
  if (!width || !height) throw new PhotoValidationError('invalid_photo');
  if (width > MAX_PHOTO_DIMENSION || height > MAX_PHOTO_DIMENSION || width * height > MAX_PHOTO_PIXELS) {
    throw new PhotoValidationError('photo_dimensions');
  }
  return { bytes, extension, mimeType };
}

document.addEventListener('DOMContentLoaded', () => {
  const i18n = window.OneOfTwoI18n;
  const form = document.getElementById('listingForm');
  const authStatus = document.getElementById('authStatus');
  const loginLink = document.getElementById('signInLink');
  const status = document.getElementById('listingStatus');
  const result = document.getElementById('listingResult');
  const resultLink = document.getElementById('listingResultLink');
  const newListingLink = document.getElementById('newListingLink');
  const preview = document.getElementById('preview');
  const previewType = document.getElementById('previewType');
  const previewCategory = document.getElementById('previewCategory');
  const previewButton = document.getElementById('previewListingButton');
  const previewPhoto = document.getElementById('previewPhoto');
  const draftButton = document.getElementById('saveDraftButton');
  const publishButton = document.getElementById('publishListingButton');
  const titleInput = document.getElementById('itemTitle');
  const categoryInput = document.getElementById('itemCategory');
  const descriptionInput = document.getElementById('itemDescription');
  const photoInput = document.getElementById('itemImage');
  const editorFields = [...form.querySelectorAll('input, select, textarea')];
  const opaquePhotoPath = /^photos\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
  const params = new URLSearchParams(location.search);
  const draftRequest = params.get('draft');
  const attemptRequest = params.get('attempt');
  const startNew = params.get('new') === '1';
  const requestPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

  let requestId;
  let attemptKey;
  let editorUserId;
  let editingDraft = draftRequest !== null;
  let attemptBlocked = false;
  let loading = true;
  let saving = false;
  let writesEnabled = false;
  let published = false;
  let savedRow;
  let localPhotoUrl;
  let photoAttempt;
  let photoCheck;
  let previewRequest = 0;

  function setMessage(element, key) {
    if (key) {
      element.dataset.i18n = key;
      i18n.translate(element);
    } else {
      delete element.dataset.i18n;
      element.textContent = '';
    }
  }

  function updateControls() {
    editorFields.forEach(field => { field.disabled = loading || saving || published; });
    previewButton.disabled = loading || saving || published;
    draftButton.disabled = loading || saving || published || attemptBlocked || !editorUserId || !writesEnabled;
    publishButton.disabled = draftButton.disabled;
    newListingLink.hidden = loading || saving || !editorUserId || (!requestId && !attemptBlocked);
  }

  function readForm() {
    if (!form.reportValidity()) return null;
    const title = titleInput.value.trim();
    if (!title) {
      setMessage(status, 'editor.enterItemName');
      titleInput.focus();
      return null;
    }
    return {
      title,
      category: categoryInput.value,
      description: descriptionInput.value.trim(),
      listing_type: form.querySelector('input[name="type"]:checked').value
    };
  }

  function checkPhoto(file) {
    if (photoCheck?.file !== file) photoCheck = { file, result: validatePhoto(file) };
    return photoCheck.result;
  }

  function showPhotoError(error) {
    setMessage(status, validationMessages.get(error?.code) ?? 'editor.invalidPhoto');
    photoInput.focus();
  }

  async function showPreview(values) {
    setMessage(previewType, `listing.type.${values.listing_type}`);
    document.getElementById('previewTitle').textContent = values.title;
    setMessage(previewCategory, `category.${values.category}`);
    document.getElementById('previewDescription').textContent = values.description;
    if (localPhotoUrl) URL.revokeObjectURL(localPhotoUrl);
    localPhotoUrl = photoInput.files[0] ? URL.createObjectURL(photoInput.files[0]) : null;
    previewPhoto.hidden = !localPhotoUrl;
    if (localPhotoUrl) previewPhoto.src = localPhotoUrl;
    else previewPhoto.removeAttribute('src');
    preview.hidden = false;
    const row = savedRow;
    if (!localPhotoUrl && row) {
      try {
        const url = await loadSavedPhoto(OneOfTwoAuth.getClient(), row);
        if (url && row === savedRow && !preview.hidden && !photoInput.files[0]) {
          previewPhoto.src = url;
          previewPhoto.hidden = false;
        }
      } catch (error) {
        console.warn('Unable to show saved listing photo:', error);
      }
    }
  }

  function findListing(client) {
    return client.rpc('oneoftwo_listing_for_edit', { request_id: requestId }).maybeSingle();
  }

  function pendingAttempt() {
    const stored = window.localStorage.getItem(attemptKey);
    return requestPattern.test(stored ?? '') ? stored : null;
  }

  function withAttemptLock(callback) {
    return globalThis.navigator?.locks?.request(attemptKey, callback) ?? callback();
  }

  function setAttemptUrl(kind) {
    history.replaceState(null, '', i18n.href(`add-listing.html?${kind}=${encodeURIComponent(requestId)}`));
  }

  async function claimAttempt() {
    await withAttemptLock(() => {
      requestId = (!startNew && pendingAttempt()) || crypto.randomUUID();
      window.localStorage.setItem(attemptKey, requestId);
      if (pendingAttempt() !== requestId) throw new Error('Listing attempt could not be persisted');
      setAttemptUrl('attempt');
    });
  }

  async function clearConfirmedAttempt() {
    try {
      await withAttemptLock(() => {
        if (pendingAttempt() === requestId) window.localStorage.removeItem(attemptKey);
      });
    } catch {
      // The confirmed row can still be recovered by this request ID.
    }
  }

  function populateDraft(row) {
    savedRow = row;
    titleInput.value = row.title;
    categoryInput.value = row.category;
    descriptionInput.value = row.description || '';
    form.querySelectorAll('input[name="type"]').forEach(input => {
      input.checked = input.value === row.listing_type;
    });
  }

  async function showConfirmedListing(row, recovered = false) {
    setAttemptUrl('draft');
    editingDraft = true;
    savedRow = row;
    await clearConfirmedAttempt();
    if (recovered) {
      if (photoInput.files[0]) {
        photoInput.value = '';
        photoInput.dispatchEvent(new Event('change'));
      }
      photoAttempt = undefined;
      populateDraft(row);
    }
    if (row.publication_status === 'published') {
      showPublished(row);
    } else {
      setMessage(status, !writesEnabled ? 'editor.writesPaused' : recovered ? 'editor.draftRestored' : 'editor.draftSaved');
      resultLink.href = 'dashboard.html';
      setMessage(resultLink, 'editor.viewDrafts');
      result.hidden = false;
    }
  }

  async function loadSavedPhoto(client, row) {
    if (row.image_path) {
      const { data } = await client.storage.from('listing-images').createSignedUrl(row.image_path, 300);
      return data?.signedUrl;
    }
    if (row.image_url?.startsWith('https://')) return row.image_url;
  }

  function showPublished(row) {
    published = true;
    setMessage(status, 'editor.published');
    resultLink.href = 'listing.html?id=' + encodeURIComponent(row.id);
    setMessage(resultLink, 'editor.viewPublished');
    result.hidden = false;
  }

  async function initialize() {
    updateControls();
    try {
      const client = OneOfTwoAuth.getClient();
      const { data, error } = await client.auth.getUser();
      const user = data?.user;
      if (!user && (!error || error.name === 'AuthSessionMissingError')) {
        setMessage(authStatus, 'editor.loginToContinue');
        loginLink.hidden = false;
        return;
      }
      if (error) throw error;

      editorUserId = user.id;
      attemptKey = `oneoftwo.listing-attempt.v1:${client.supabaseUrl ?? ''}:${editorUserId}`;
      setMessage(authStatus, 'editor.signedIn');
      try {
        const readiness = await client.rpc('oneoftwo_listing_writes_enabled');
        if (readiness.error) throw readiness.error;
        writesEnabled = readiness.data === true;
      } catch (error) {
        console.warn('Unable to check listing write availability:', error);
      }
      if (!writesEnabled) {
        setMessage(status, 'editor.writesPaused');
      }
      let stored;
      try { stored = pendingAttempt(); } catch { /* Report a persistence failure if a new save is requested. */ }
      requestId = draftRequest ?? attemptRequest ?? (startNew ? null : stored);
      if (!requestId && draftRequest === null && attemptRequest === null) return;
      if (!requestPattern.test(requestId ?? '')) {
        if (editingDraft) throw new Error('Invalid draft link');
        attemptBlocked = true;
        setMessage(status, 'editor.attemptUnavailable');
        return;
      }
      const response = await findListing(client);
      if (response.error) throw response.error;
      if (editingDraft) {
        if (!response.data) throw new Error('Draft not found');
        populateDraft(response.data);
        if (savedRow.publication_status === 'published') showPublished(savedRow);
      } else if (response.data) {
        await showConfirmedListing(response.data, true);
      } else if (stored === requestId) {
        setAttemptUrl('attempt');
        if (writesEnabled) setMessage(status, 'editor.attemptPending');
      } else {
        attemptBlocked = true;
        setMessage(status, 'editor.attemptUnavailable');
      }
    } catch (error) {
      console.error('Unable to open listing editor:', error);
      if (requestId && !editingDraft && editorUserId) {
        attemptBlocked = true;
        setMessage(status, 'editor.saveError.read');
      } else {
        editorUserId = null;
        setMessage(authStatus, editingDraft ? 'editor.draftOpenError' : 'editor.authCheckError');
      }
      if (editingDraft) {
        resultLink.href = 'dashboard.html';
        setMessage(resultLink, 'editor.backToDrafts');
        result.hidden = false;
      }
    } finally {
      loading = false;
      updateControls();
    }
  }

  async function uploadPhoto(client, photo, validated) {
    if (photoAttempt?.file !== photo) {
      const { data: path, error } = await client.rpc('oneoftwo_reserve_listing_photo', { extension: validated.extension });
      if (error) throw error;
      if (typeof path !== 'string' || !opaquePhotoPath.test(path) || !path.endsWith(`.${validated.extension}`)) {
        throw new Error('Invalid listing photo reservation');
      }
      photoAttempt = { file: photo, path, uploaded: false };
    }
    if (!photoAttempt.uploaded) {
      // Keep the reservation and immutable bytes across an uncertain response.
      // Only the verifier can confirm that these exact bytes were stored.
      const { data, error } = await client.functions.invoke('listing-photo-verify-upload', {
        headers: {
          'Content-Type': validated.mimeType,
          'x-oneoftwo-photo-path': photoAttempt.path
        },
        body: validated.bytes
      });
      if (error) {
        const response = error.context;
        const detail = typeof response?.json === 'function' ? await response.json().catch(() => null) : null;
        const message = validationMessages.get(detail?.error);
        if (message) throw new PhotoUploadError(message);
        if (response?.status === 413) throw new PhotoUploadError('editor.photoTooLarge');
        if (response?.status === 422) throw new PhotoUploadError('editor.invalidPhoto');
        if (response?.status === 409) throw new PhotoUploadError('editor.photoUploadConflict');
        if (response?.status === 401) throw new PhotoUploadError('editor.saveError.session');
        throw error;
      }
      if (data?.verified !== true) throw new PhotoUploadError('editor.saveError.photo');
      photoAttempt.uploaded = true;
    }
    return photoAttempt.path;
  }

  async function removeUnusedPhotos(client, imagePath, oldPath) {
    if (!oldPath || oldPath === imagePath || oldPath.startsWith('photos/')) return;
    try {
      const { error } = await client.storage.from('listing-images').remove([oldPath]);
      if (error) console.warn('Unable to remove superseded listing photo:', error);
    } catch (error) {
      console.warn('Unable to remove superseded listing photo:', error);
    }
  }

  async function save(publicationStatus) {
    if (loading || saving || published || attemptBlocked || !editorUserId || !writesEnabled) return;
    setMessage(status);
    const values = readForm();
    if (!values) return;
    const photo = photoInput.files[0];
    saving = true;
    updateControls();
    result.hidden = true;
    let operation = 'session';

    try {
      setMessage(status, 'editor.saving');
      const client = OneOfTwoAuth.getClient();
      const { data, error } = await client.auth.getUser();
      if (error || data?.user?.id !== editorUserId) {
        editorUserId = null;
        loginLink.hidden = false;
        throw error || new Error('Session changed');
      }

      if (!requestId) {
        operation = 'attempt';
        try { await claimAttempt(); }
        catch (error) { requestId = undefined; throw error; }
      }
      operation = 'read';
      const current = await findListing(client);
      if (current.error) throw current.error;
      const previous = current.data;
      if (previous && (!editingDraft || previous.publication_status === 'published')) {
        await showConfirmedListing(previous, true);
        return;
      }
      if (editingDraft && !previous) throw new Error('Draft not found');
      if (!editingDraft) {
        operation = 'attempt';
        if (pendingAttempt() !== requestId) {
          attemptBlocked = true;
          setMessage(status, 'editor.attemptUnavailable');
          return;
        }
      }
      let validated;
      if (photo) {
        setMessage(status, 'editor.checkingPhoto');
        try { validated = await checkPhoto(photo); }
        catch (error) { showPhotoError(error); return; }
      }
      setMessage(status, 'editor.saving');

      operation = 'photo';
      const imagePath = photo ? await uploadPhoto(client, photo, validated) : previous?.image_path ?? null;
      operation = 'save';
      const payload = {
        ...values,
        publication_status: publicationStatus,
        image_path: imagePath,
        image_url: photo ? null : previous?.image_url ?? null
      };
      const table = client.from('listings');
      const write = previous
        ? table.update(payload).eq('id', previous.id).eq('publication_status', 'draft')
        : table.insert({ ...payload, user_id: editorUserId, client_request_id: requestId });
      const response = await write.select('id,publication_status').maybeSingle();
      if (!previous && response.error?.code === '23505') {
        const winner = await findListing(client);
        if (!winner.error && winner.data) {
          await showConfirmedListing(winner.data, true);
          return;
        }
      }
      if (response.error) throw response.error;
      if (!response.data) {
        const latest = await findListing(client);
        if (latest.error) throw latest.error;
        if (latest.data?.publication_status === 'published') {
          await showConfirmedListing(latest.data, true);
          return;
        }
        throw new Error('Listing changed before save');
      }
      await removeUnusedPhotos(client, imagePath, previous?.image_path);
      await showConfirmedListing({ ...payload, ...response.data });
    } catch (error) {
      if (error instanceof PhotoUploadError) {
        setMessage(status, error.messageKey);
      } else {
        console.error('Listing operation failed:', operation, error);
        setMessage(status, `editor.saveError.${operation}`);
      }
    } finally {
      saving = false;
      updateControls();
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (loading || saving || published) return;
    setMessage(status);
    const values = readForm();
    if (!values) return;
    const request = ++previewRequest;
    const photo = photoInput.files[0];
    if (photo) {
      setMessage(status, 'editor.checkingPhoto');
      try { await checkPhoto(photo); }
      catch (error) {
        if (request === previewRequest && !saving) showPhotoError(error);
        return;
      }
      if (request !== previewRequest || saving || published) return;
      setMessage(status);
    }
    await showPreview(values);
  });
  draftButton.addEventListener('click', () => save('draft'));
  publishButton.addEventListener('click', () => save('published'));
  photoInput.addEventListener('change', () => {
    previewRequest++;
    photoCheck = undefined;
    if (localPhotoUrl) URL.revokeObjectURL(localPhotoUrl);
    localPhotoUrl = null;
    preview.hidden = true;
  });
  previewPhoto.addEventListener('error', () => { previewPhoto.hidden = true; });

  for (const [field, key] of [[titleInput, 'editor.enterItemName'], [categoryInput, 'editor.categoryRequired']]) {
    function updateValidationMessage() {
      field.setCustomValidity(field.validity.valueMissing ? i18n.t(key) : '');
    }

    field.addEventListener('invalid', updateValidationMessage);
    field.addEventListener('input', updateValidationMessage);
    field.addEventListener('change', updateValidationMessage);
    document.addEventListener('oneoftwo:languagechange', () => {
      if (field.validity.customError) updateValidationMessage();
    });
  }

  initialize();
});
