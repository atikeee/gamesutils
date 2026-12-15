(() => {
    const fields = ['tech', 'top', 'prod', 'design', 'masklayer', 'module'];

    async function refreshSuggestions(field) {
        const input = document.querySelector(`[name="${field}"]`);
        if (!input) return;
        try {
            const response = await fetch(`/linux/find-path/suggestions?category=${encodeURIComponent(field)}&q=${encodeURIComponent(input.value.trim())}`);
            const payload = await response.json();
            if (!response.ok || payload.status !== 'success') return;
            const datalist = document.getElementById(`linux${field[0].toUpperCase()}${field.slice(1)}Suggestions`);
            datalist?.replaceChildren(...payload.values.map(value => {
                const option = document.createElement('option');
                option.value = value;
                return option;
            }));
        } catch (_) {}
    }

    fields.forEach(field => {
        document.querySelector(`[name="${field}"]`)?.addEventListener('input', () => refreshSuggestions(field));
    });

    function syncSearchModeFromModule() {
        const moduleInput = document.querySelector('[name="module"]');
        const mode = moduleInput?.value.trim() ? 'module' : 'top';
        const radio = document.querySelector(`input[name="mode"][value="${mode}"]`);
        if (radio) radio.checked = true;
    }

    const moduleInput = document.querySelector('[name="module"]');
    moduleInput?.addEventListener('input', syncSearchModeFromModule);
    syncSearchModeFromModule();

    // Linux specific code
    const linuxForm = document.getElementById('linuxFindPathForm');
    const linuxSubmit = document.getElementById('linuxFindPathSubmit');
    const testConnection = document.getElementById('linuxConnectionTest');
    const linuxStatus = document.getElementById('linuxFindPathStatus');
    const linuxResults = document.getElementById('linuxResults');
    const linuxCommandPanel = document.querySelector('.linux-command-panel');
    const linuxCommandOutput = document.getElementById('linuxCommandOutput');

    function renderResults(resultList) {
        linuxResults.replaceChildren();
        (resultList || []).forEach(result => {
            const card = document.createElement('article');
            card.className = 'linux-host-result';

            const header = document.createElement('div');
            header.className = 'linux-host-header';
            const host = document.createElement('strong');
            host.textContent = result.host;
            const state = document.createElement('span');
            state.className = `linux-host-state ${result.ok ? 'ok' : 'error'}`;
            state.textContent = result.output ? (result.ok ? 'Connected' : 'Failed') : (result.ok ? 'Success' : 'Failed');
            header.append(host, state);
            card.appendChild(header);

            if (result.output) {
                const output = document.createElement('pre');
                output.className = 'linux-host-output';
                output.textContent = result.output;
                card.appendChild(output);
            }
            if (!result.ok && result.error) {
                const error = document.createElement('pre');
                error.className = 'linux-host-output linux-host-error';
                error.textContent = result.error;
                card.appendChild(error);
            }
            if (result.paths?.length) {
                const list = document.createElement('ol');
                list.className = 'linux-path-list';
                result.paths.slice(0, 100).forEach(path => {
                    const item = document.createElement('li');
                    item.textContent = path;
                    list.appendChild(item);
                });
                card.appendChild(list);
            } else if (result.ok && !result.output) {
                const empty = document.createElement('p');
                empty.className = 'linux-host-empty';
                empty.textContent = 'No matching paths returned.';
                card.appendChild(empty);
            }
            linuxResults.appendChild(card);
        });
    }

    async function refreshLinuxSuggestions(field) {
        const input = document.querySelector(`[name="${field}"]`);
        if (!input) return;
        try {
            const response = await fetch(`/linux/find-path/suggestions?category=${encodeURIComponent(field)}&q=${encodeURIComponent(input.value.trim())}`);
            const payload = await response.json();
            if (!response.ok || payload.status !== 'success') return;
            const datalist = document.getElementById(`linux${field[0].toUpperCase()}${field.slice(1)}Suggestions`);
            datalist?.replaceChildren(...payload.values.map(value => {
                const option = document.createElement('option');
                option.value = value;
                return option;
            }));
        } catch (_) {}
    }

    fields.forEach(field => {
        document.querySelector(`[name="${field}"]`)?.addEventListener('input', () => refreshLinuxSuggestions(field));
    });

    testConnection?.addEventListener('click', async () => {
        testConnection.disabled = true;
        linuxSubmit.disabled = true;
        linuxStatus.className = '';
        linuxStatus.textContent = 'Testing SSO SSH connectivity on both systems…';
        linuxResults.replaceChildren();
        linuxCommandPanel.hidden = true;
        try {
            const response = await fetch('/linux/find-path/test', { method: 'POST' });
            const data = await response.json();
            renderResults(data.results);
            const connected = (data.results || []).filter(result => result.ok).length;
            linuxStatus.textContent = `Connection test completed: ${connected}/${(data.results || []).length} host(s) connected.`;
            linuxStatus.className = connected ? '' : 'error';
        } catch (error) {
            linuxStatus.className = 'error';
            linuxStatus.textContent = error.message || 'Could not test SSH connectivity.';
        } finally {
            testConnection.disabled = false;
            linuxSubmit.disabled = false;
        }
    });

    linuxForm?.addEventListener('submit', async event => {
        event.preventDefault();
        linuxSubmit.disabled = true;
        testConnection.disabled = true;
        linuxStatus.className = '';
        linuxStatus.textContent = 'Searching both systems…';
        linuxResults.replaceChildren();
        linuxCommandPanel.hidden = true;
        try {
            syncSearchModeFromModule();
            const response = await fetch('/linux/find-path/search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(Object.fromEntries(new FormData(linuxForm).entries()))
            });
            const data = await response.json();
            if (data.command) {
                linuxCommandOutput.textContent = data.command;
                linuxCommandPanel.hidden = false;
            }
            linuxStatus.className = response.ok ? '' : 'error';
            linuxStatus.textContent = response.ok
                ? (data.message || `Search completed. ${data.results.filter(result => result.ok).length} host(s) succeeded.`)
                : (data.message || 'Search failed.');
            renderResults(data.results);
            fields.forEach(refreshLinuxSuggestions);
        } catch (error) {
            linuxStatus.className = 'error';
            linuxStatus.textContent = error.message || 'Could not execute the search.';
        } finally {
            linuxSubmit.disabled = false;
            testConnection.disabled = false;
        }
    });
})();
