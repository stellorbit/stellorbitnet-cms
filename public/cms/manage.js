// カテゴリ管理・プロフィール編集・下書き記事の削除の画面
// showToast / escapeHtml / allPosts / loadPosts は index.html 側で定義される
(function () {
  let openSeq = 0;
  let categoryState = null; // { names: Map<slug, 名前>, parents: Map<子slug, 親slug> }
  let deleteSlug = null;
  let deletePlanReady = false;
  let deleting = false;

  const byId = (id) => document.getElementById(id);

  // src/categories.js の toTermSlug と同じ変換
  const toTermSlug = (name) => name.trim().toLowerCase().replace(/[\\/?#%:*"<>|\s]+/g, '-').replace(/^\.+/, '');

  async function requestJson(url, options) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  const postJson = (url, body) => requestJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  function openModal(id) {
    byId(id).classList.add('active');
    return ++openSeq;
  }

  window.closeManageModal = function (id) {
    if (id === 'delete-modal' && deleting) return;
    openSeq++;
    byId(id).classList.remove('active');
  };

  /* ---------- カテゴリ管理 ---------- */

  window.openCategoryModal = async function () {
    const seq = openModal('category-modal');
    categoryState = null;
    byId('category-save').disabled = true;
    byId('category-new-parent').value = '';
    byId('category-rows').textContent = '読み込み中...';
    try {
      const { parents } = await requestJson('/api/categories');
      if (seq !== openSeq) return;
      const state = { names: new Map(), parents: new Map() };
      const addName = (name) => {
        const slug = toTermSlug(String(name));
        if (slug && !state.names.has(slug)) state.names.set(slug, String(name).trim());
        return slug;
      };
      allPosts.forEach((post) => (post.categories || []).forEach(addName));
      Object.entries(parents).forEach(([child, parent]) => {
        const childSlug = addName(child);
        const parentSlug = addName(parent);
        if (childSlug && parentSlug) state.parents.set(childSlug, parentSlug);
      });
      categoryState = state;
      byId('category-save').disabled = false;
      renderCategoryRows();
    } catch (err) {
      if (seq === openSeq) byId('category-rows').textContent = '読み込みに失敗しました: ' + err.message;
    }
  };

  function renderCategoryRows() {
    const { names, parents } = categoryState;
    const counts = new Map();
    allPosts.forEach((post) => {
      new Set((post.categories || []).map((name) => toTermSlug(String(name)))).forEach((slug) => {
        counts.set(slug, (counts.get(slug) || 0) + 1);
      });
    });
    const hasChildren = new Set(parents.values());
    const sorted = [...names.entries()].sort((a, b) => a[1].localeCompare(b[1], 'ja'));
    // 子になっているカテゴリは、親の候補に出さない
    const candidates = sorted.filter(([slug]) => !parents.has(slug));

    byId('category-rows').innerHTML = sorted.map(([slug, name]) => {
      const options = ['<option value="">なし</option>'].concat(candidates
        .filter(([candidate]) => candidate !== slug)
        .map(([candidate, label]) => '<option value="' + escapeHtml(candidate) + '"' +
          (parents.get(slug) === candidate ? ' selected' : '') + '>' + escapeHtml(label) + '</option>'));
      const locked = hasChildren.has(slug);
      return '<div class="manage-row">' +
        '<span class="manage-name">' + escapeHtml(name) + '<small>記事' + (counts.get(slug) || 0) + '件' + (locked ? '・子あり' : '') + '</small></span>' +
        '<select class="form-control" data-slug="' + escapeHtml(slug) + '" aria-label="' + escapeHtml(name) + 'の親カテゴリ"' +
        (locked ? ' disabled' : '') + '>' + options.join('') + '</select>' +
      '</div>';
    }).join('') || '<p class="manage-note">カテゴリがありません。</p>';

    byId('category-rows').onchange = (event) => {
      const { slug } = event.target.dataset;
      if (!slug) return;
      if (event.target.value) parents.set(slug, event.target.value);
      else parents.delete(slug);
      renderCategoryRows();
    };
  }

  window.addParentCategory = function () {
    if (!categoryState) return;
    const input = byId('category-new-parent');
    const name = input.value.trim();
    const slug = toTermSlug(name);
    if (!slug || name.includes(',')) {
      showToast('カテゴリ名を入力してください（カンマは使えません）');
      return;
    }
    if (categoryState.names.has(slug)) {
      showToast('同じ名前のカテゴリがあります');
      return;
    }
    categoryState.names.set(slug, name);
    input.value = '';
    renderCategoryRows();
    showToast('子カテゴリの親に「' + name + '」を選んで保存してください');
  };

  window.saveCategories = async function () {
    if (!categoryState) return;
    const { names, parents } = categoryState;
    const body = Object.fromEntries([...parents].map(([child, parent]) => [names.get(child), names.get(parent)]));
    const button = byId('category-save');
    button.disabled = true;
    try {
      await postJson('/api/categories', { parents: body });
      showToast('カテゴリの親子関係を保存しました');
      closeManageModal('category-modal');
    } catch (err) {
      showToast('保存に失敗しました: ' + err.message);
    } finally {
      button.disabled = false;
    }
  };

  /* ---------- プロフィール ---------- */

  window.openProfileModal = async function () {
    const seq = openModal('profile-modal');
    const name = byId('profile-name');
    const text = byId('profile-text');
    const button = byId('profile-save');
    name.value = '';
    text.value = '';
    name.disabled = text.disabled = button.disabled = true;
    try {
      const profile = await requestJson('/api/profile');
      if (seq !== openSeq) return;
      name.value = profile.name;
      text.value = profile.text;
      name.disabled = text.disabled = button.disabled = false;
    } catch (err) {
      if (seq === openSeq) showToast('プロフィールの読み込みに失敗しました: ' + err.message);
    }
  };

  window.saveProfile = async function (event) {
    event.preventDefault();
    const button = byId('profile-save');
    button.disabled = true;
    try {
      await postJson('/api/profile', { name: byId('profile-name').value, text: byId('profile-text').value });
      showToast('プロフィールを保存しました');
      closeManageModal('profile-modal');
    } catch (err) {
      showToast('保存に失敗しました: ' + err.message);
    } finally {
      button.disabled = false;
    }
  };

  /* ---------- 下書き記事の削除 ---------- */

  function listHtml(title, items, warning) {
    if (!items.length) return '';
    return '<div class="manage-list' + (warning ? ' is-warning' : '') + '"><strong>' + title + '</strong><ul>' +
      items.map((item) => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul></div>';
  }

  window.updateDeleteButton = function () {
    byId('delete-run').disabled = deleting || !deletePlanReady || byId('delete-confirm').value.trim() !== deleteSlug;
  };

  window.openDeleteModal = async function (slug) {
    const post = allPosts.find((item) => item && item.slug === slug);
    if (!post || deleting) return;
    const seq = openModal('delete-modal');
    deleteSlug = slug;
    deletePlanReady = false;
    byId('delete-title').textContent = post.title;
    byId('delete-slug-label').textContent = slug;
    byId('delete-confirm').value = '';
    byId('delete-plan').textContent = '削除の対象を確認しています...';
    updateDeleteButton();
    try {
      const plan = await requestJson('/api/posts/delete-plan?slug=' + encodeURIComponent(slug));
      if (seq !== openSeq) return;
      byId('delete-plan').innerHTML =
        listHtml('リンクが切れる可能性があるファイル', plan.linkedFrom, true) +
        listHtml('削除するファイル（一覧の項目も消えます）', plan.files) +
        listHtml('他で使われているため残す画像', plan.keptImages);
      deletePlanReady = true;
      updateDeleteButton();
    } catch (err) {
      if (seq === openSeq) byId('delete-plan').textContent = '確認に失敗しました: ' + err.message;
    }
  };

  window.runDeletePost = async function (event) {
    event.preventDefault();
    if (byId('delete-run').disabled) return;
    const slug = deleteSlug;
    deleting = true;
    updateDeleteButton();
    try {
      await postJson('/api/posts/delete', { slug, confirmSlug: byId('delete-confirm').value.trim() });
      deleting = false;
      closeManageModal('delete-modal');
      showToast('記事を削除しました: ' + slug);
      await loadPosts(true);
    } catch (err) {
      showToast('削除に失敗しました: ' + err.message);
    } finally {
      deleting = false;
      updateDeleteButton();
    }
  };
})();
