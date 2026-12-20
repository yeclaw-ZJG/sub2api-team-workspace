(function () {
  'use strict';

  const roleNames = { admin: '最高管理员', leader: '管理员', hr: '人事', pm: '项目经理', staff: '员工' };
  const colors = { admin: 'blue pcm-chief', leader: 'blue', hr: 'ok', pm: 'pcm-pm', staff: '' };
  const cnTime = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  function timeText(iso) {
    if (!iso || !Number.isFinite(Date.parse(iso))) return '—';
    if (!/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso)) return when(iso);
    return cnTime.format(new Date(iso)).replaceAll('/', '-');
  }

  function rolesOf(person) {
    const roles = [];
    if (person.admin) roles.push('admin');
    else if (person.leader) roles.push('leader');
    if (person.hr) roles.push('hr');
    if (person.pm.length) roles.push('pm');
    return roles.length ? roles : ['staff'];
  }

  function identity(name, id) {
    const initial = Array.from(name || '·')[0];
    return `<div class="pcm-person"><span class="pcm-face pcm-tone-${initial.codePointAt(0) % 5}" aria-hidden="true">${esc(initial)}</span>
      <div><b>${esc(name)}</b>${id ? `<small>账号 ID　${esc(id)}</small>` : ''}</div></div>`;
  }

  function summary(employees) {
    const joined = employees.filter(e => e.project).length;
    const bound = employees.filter(e => e.active_keys > 0).length;
    const pm = employees.filter(e => e.pm.length).length;
    const tiles = [
      ['roles', '在职成员', employees.length],
      ['keys', '已绑定 Key', bound],
      ['projects', '已加入项目', joined],
      ['account', '项目经理', pm]
    ];
    return `<section class="pcm-summary" aria-label="公司成员概览">${tiles.map(([symbol, label, value]) =>
      `<div class="pcm-stat"><i>${icon(symbol)}</i><div><span>${label}</span><strong>${num(value)}<small>人</small></strong></div></div>`
    ).join('')}</section>`;
  }

  function canRemove(person, me) {
    return person.removable === true && !person.admin && person.employee !== me.employee &&
      Boolean(person.employee && person.title && person.version);
  }

  function removeDialog(person) {
    const { employee, version, title, active_keys, project, pm } = person;
    const projects = pm.map(name => '「' + esc(name) + '」').join('、');
    const impact = [
      '员工账号' + (active_keys ? '和全部 ' + num(active_keys) + ' 把 Key（含主、子 Key）' : '') + '将立即失效。',
      project ? '员工将退出「' + esc(project) + '」。' : '',
      pm.length ? projects + ' 的 PM 岗位将转为待补。' : '',
      '当月费用保留，历史用量仍可查询。'
    ];
    const body = `<div class="pcm-remove">
      ${identity(title, employee)}
      <ul>${impact.filter(Boolean).map(line => '<li>' + line + '</li>').join('')}</ul>
      <label>请输入员工全名「${esc(title)}」确认移除
        <input name="confirm" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入完整姓名">
      </label>
    </div>`;
    dialog('离职移除', body, d => {
      if (d.confirm !== title) throw Error('姓名与要移除的员工不一致，请核对后重试。');
      return api('members/remove', { employee, version, confirm: d.confirm });
    }, '确认移除', true);
    const input = $('.pcm-remove input', modal);
    const submit = $('.confirm', modal);
    const check = () => { submit.disabled = input.value !== title; };
    input.addEventListener('input', check);
    check();
  }

  function filterSelect(name, label, options) {
    return `<select name="${name}" aria-label="${label}">${Object.entries(options).map(([key, text]) =>
      `<option value="${key}">${text}</option>`).join('')}</select>`;
  }

  const note = () => `<div class="pcm-note">${icon('access')}
    <div><b>离职移除后</b>，员工账号及所有主、子 Key 立即失效，员工退出项目，所负责的 PM 岗位待补。当月费用保留，历史用量可查。</div></div>`;

  function directory(host, data, me) {
    const names = new Map();
    const people = data.employees.map((person, index) => {
      names.set(person.title, (names.get(person.title) || 0) + 1);
      const roles = rolesOf(person);
      const text = [person.title, person.employee, person.project, ...person.pm, ...roles.map(r => roleNames[r])];
      return { person, index, roles, text: text.join(' ').toLowerCase() };
    });
    const records = data.removed.map(item => {
      const date = timeText(item.removed_at);
      return { item, date, text: [item.title, item.actor, date].join(' ').toLowerCase() };
    }).sort((a, b) => (Date.parse(b.item.removed_at) || 0) - (Date.parse(a.item.removed_at) || 0));

    host.innerHTML = summary(data.employees) + box(`
      <div class="pcm-toolbar">
        <div class="pcm-tabs" role="group" aria-label="成员列表">
          <button type="button" data-list="current" aria-pressed="true">${icon('roles')}在职成员<span>${num(people.length)}</span></button>
          <button type="button" data-list="history" aria-pressed="false">${icon('audit')}移除记录<span>${num(records.length)}</span></button>
        </div>
        <div class="pcm-result"><span role="status" aria-live="polite"></span><button type="button" hidden>清除筛选</button></div>
      </div>
      <div class="pcm-controls">
        <div class="pcm-query">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.75"/><path d="m16 16 5 5"/></svg>
          <input type="search" autocomplete="off" aria-label="搜索成员" placeholder="搜索姓名、账号 ID 或项目">
        </div>
        <div class="pcm-filters">
          ${filterSelect('role', '筛选成员角色', { '': '全部角色', ...roleNames })}
          ${filterSelect('key', '筛选 Key 绑定状态', { '': 'Key 状态', yes: '已绑定 Key', no: '未绑定 Key' })}
          ${filterSelect('project', '筛选入组状态', { '': '入组状态', yes: '已入组', no: '未入组' })}
        </div>
      </div>
      ${note()}
      <div class="pcm-list"></div>`, 'pcm-panel');

    const tabs = all('[data-list]', host);
    const query = $('input[type=search]', host);
    const filters = $('.pcm-filters', host);
    const role = $('[name=role]', filters), key = $('[name=key]', filters), project = $('[name=project]', filters);
    const result = $('.pcm-result [role=status]', host), clear = $('.pcm-result button', host);
    const list = $('.pcm-list', host);
    const terms = { current: '', history: '' };
    let mode = 'current';

    function currentRow({ person: e, roles, index }) {
      const managed = e.pm.length ? `<small class="pcm-managed">负责项目 · ${esc(e.pm.join('、'))}</small>` : '';
      const binding = e.active_keys > 0
        ? `<span class="pcm-bound">已绑定</span><small>共 ${num(e.active_keys)} 把 Key</small>`
        : '<span class="pcm-unbound">未绑定</span>';
      const remove = canRemove(e, me)
        ? `<button type="button" class="btn danger" data-remove="${index}" aria-label="离职移除 ${esc(e.title)}">离职移除</button>`
        : '';
      return [
        identity(e.title, names.get(e.title) > 1 ? e.employee : ''),
        `<div class="pcm-roles">${roles.map(r => tag(roleNames[r], colors[r])).join('')}</div>`,
        '<div>' + binding + '</div>',
        `<div class="pcm-project">${e.project ? esc(e.project) : '<span class="muted">未入组</span>'}${managed}</div>`,
        remove
      ];
    }

    function renderList() {
      const term = query.value.trim().toLowerCase();
      const history = mode === 'history';
      const filtered = term || (!history && (role.value || key.value || project.value));
      clear.hidden = !filtered;
      let rows;
      if (history) {
        rows = records.filter(r => r.text.includes(term)).map(({ item, date }) => [
          identity(item.title), esc(item.actor || '—'), num(item.key_count) + ' 把', esc(date)
        ]);
        list.innerHTML = table(['已移除成员', '操作人', '失效 Key', '移除时间（北京时间）'], rows,
          term ? '没有匹配的移除记录' : '暂无移除记录');
      } else {
        rows = people.filter(({ person, roles, text }) =>
          text.includes(term) && (!role.value || roles.includes(role.value)) &&
          (!key.value || (person.active_keys > 0) === (key.value === 'yes')) &&
          (!project.value || Boolean(person.project) === (project.value === 'yes'))
        ).map(currentRow);
        list.innerHTML = table(['员工姓名', '角色', 'Key 绑定', '所在项目', '操作'], rows,
          filtered ? '没有符合筛选条件的成员' : '暂无在职成员');
      }
      result.textContent = (filtered ? '匹配 ' : '共 ') + num(rows.length) + (history ? ' 条记录' : ' 人');
      const grid = $('table', list);
      if (grid) grid.setAttribute('aria-label', history ? '移除记录' : '在职成员');
    }

    for (const tab of tabs) tab.addEventListener('click', () => {
      mode = tab.dataset.list;
      const history = mode === 'history';
      for (const item of tabs) item.setAttribute('aria-pressed', String(item === tab));
      host.classList.toggle('pcm-history', history);
      filters.hidden = history;
      $('.pcm-note', host).hidden = history;
      query.placeholder = history ? '搜索姓名、操作人或日期' : '搜索姓名、账号 ID 或项目';
      query.setAttribute('aria-label', history ? '搜索移除记录' : '搜索成员');
      query.value = terms[mode];
      renderList();
    });
    query.addEventListener('input', () => {
      terms[mode] = query.value;
      renderList();
    });
    filters.addEventListener('change', renderList);
    clear.addEventListener('click', () => {
      terms[mode] = query.value = '';
      if (mode === 'current') role.value = key.value = project.value = '';
      renderList();
      query.focus();
    });
    list.addEventListener('click', event => {
      const action = event.target.closest('[data-remove]');
      if (!action || mode !== 'current' || modal.open || busy) return;
      const person = people[Number(action.dataset.remove)]?.person;
      if (person && canRemove(person, me)) removeDialog(person);
    });
    renderList();
  }

  window.renderMembers = async function renderMembers(root, D) {
    const me = D?.me;
    if (!me || !(me.admin || me.leader || me.hr)) {
      root.innerHTML = box(empty('当前账号没有公司成员管理权限。'));
      return;
    }
    const host = document.createElement('div');
    host.className = 'team-members';
    host.innerHTML = box('<div class="empty" role="status">正在读取公司成员…</div>');
    root.replaceChildren(host);
    try {
      const data = await api('members');
      if (!host.isConnected || host.parentNode !== root) return;
      if (!Array.isArray(data?.employees) || !Array.isArray(data?.removed)) {
        throw Error('成员数据不完整，请重新加载。');
      }
      directory(host, data, me);
    } catch (error) {
      if (!host.isConnected || host.parentNode !== root) return;
      if (error.code === 401) return fail(error);
      const message = error.message === 'Failed to fetch' ? '网络暂时无法连接。' : error.message;
      host.innerHTML = box(`<div class="empty pcm-error" role="alert">${esc(message || '暂时无法读取公司成员。')}
        <button class="btn soft" type="button">${icon('refresh')}重新加载</button></div>`);
      $('button', host).addEventListener('click', () => renderMembers(root, D));
    }
  };
})();

