export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,X-App-Key"
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...cors } });

    if (!env.APP_KEY || (request.headers.get("X-App-Key") || "") !== env.APP_KEY)
      return json({ error: "Wrong or missing app key" }, 401);

    const host = "https://" + (env.PLAID_ENV || "sandbox") + ".plaid.com";
    const plaid = async (path, body) => {
      const r = await fetch(host + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: env.PLAID_CLIENT_ID || "6b144c19346ecd000e518c84",
          secret: env.PLAID_SECRET,
          ...body
        })
      });
      return r.json();
    };

    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    try {
      if (path === "/link-token") {
        let req = {}; try { req = await request.json(); } catch (e) {}
        const body = {
          user: { client_user_id: "owner" },
          client_name: "My Budget",
          country_codes: ["US"],
          language: "en"
        };
        if (env.REDIRECT_URI) body.redirect_uri = env.REDIRECT_URI;
        if (req && req.update) {
          // Update mode: repair the existing bank login in place —
          // same connection, same transaction ids, no re-import.
          const items = JSON.parse((await env.PLAID_KV.get("items")) || "[]");
          const token = items.length ? await env.PLAID_KV.get("token:" + items[0].item_id) : null;
          if (!token) return json({ error: "No bank connected yet" }, 400);
          body.access_token = token;
        } else {
          body.products = ["transactions"];
        }
        const r = await plaid("/link/token/create", body);
        if (r.error_code) return json({ error: r.error_message }, 400);
        return json({ link_token: r.link_token });
      }

      if (path === "/exchange") {
        const { public_token, institution } = await request.json();
        const r = await plaid("/item/public_token/exchange", { public_token });
        if (r.error_code) return json({ error: r.error_message }, 400);
        // One bank, one link: remove every old connection first so
        // reconnecting never doubles transactions.
        const old = JSON.parse((await env.PLAID_KV.get("items")) || "[]");
        for (const it of old) {
          if (it.item_id === r.item_id) continue;
          const tok = await env.PLAID_KV.get("token:" + it.item_id);
          if (tok) await plaid("/item/remove", { access_token: tok });
          await env.PLAID_KV.delete("token:" + it.item_id);
          await env.PLAID_KV.delete("cursor:" + it.item_id);
        }
        await env.PLAID_KV.delete("cursor:" + r.item_id);
        await env.PLAID_KV.put("items", JSON.stringify([{ item_id: r.item_id, institution: institution || "Bank" }]));
        await env.PLAID_KV.put("token:" + r.item_id, r.access_token);
        return json({ ok: true });
      }

      if (path === "/items") {
        const items = JSON.parse((await env.PLAID_KV.get("items")) || "[]");
        return json({ items: items.map(i => ({ institution: i.institution })) });
      }

      if (path === "/sync") {
        const items = JSON.parse((await env.PLAID_KV.get("items")) || "[]");
        const added = [], issues = [];
        for (const it of items) {
          const token = await env.PLAID_KV.get("token:" + it.item_id);
          if (!token) continue;
          let cursor = (await env.PLAID_KV.get("cursor:" + it.item_id)) || undefined;
          let more = true, guard = 0;
          while (more && guard++ < 20) {
            const r = await plaid("/transactions/sync", { access_token: token, cursor, count: 250 });
            if (r.error_code) { issues.push({ institution: it.institution, code: r.error_code, msg: r.error_message }); more = false; break; }
            (r.added || []).forEach(t => {
              if (!t.pending) added.push({
                id: t.transaction_id,
                date: t.date,
                name: t.merchant_name || t.name,
                amount: t.amount,
                institution: it.institution
              });
            });
            cursor = r.next_cursor;
            more = r.has_more;
          }
          if (cursor) await env.PLAID_KV.put("cursor:" + it.item_id, cursor);
        }
        return json({ added, issues });
      }

      if (path === "/balances") {
        const items = JSON.parse((await env.PLAID_KV.get("items")) || "[]");
        const accounts = [];
        for (const it of items) {
          const token = await env.PLAID_KV.get("token:" + it.item_id);
          if (!token) continue;
          const r = await plaid("/accounts/balance/get", { access_token: token });
          (r.accounts || []).forEach(a => accounts.push({
            institution: it.institution,
            name: a.name,
            type: a.type,
            balance: a.balances.current
          }));
        }
        return json({ accounts });
      }

      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }
};
