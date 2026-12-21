import FolderNavigation from "../components/library/FolderNavigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertCircle, ArrowDownWideNarrow, BookOpen, BookmarkPlus, ChevronDown, ChevronLeft, ChevronRight,
  FileText, FolderOpen, PanelLeftClose, PanelLeftOpen, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../components/Toast";
import Highlight from "../components/library/Highlight";
import ReaderPane from "../components/library/ReaderPane";
import { api } from "../lib/api";
import { cleanExcerpt, loadSavedViews, savedQuery, storeSavedViews, readPreference, writePreference } from "../lib/library";
import { useMediaQuery } from "../lib/useMediaQuery";
import type { SearchResponse, Source } from "../lib/types";
import { documentTypeLabel, formatDate, formatNumber } from "../lib/format";

const PAGE_SIZE = 30;
export default function LibraryPage() {
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const { toast } = useToast();
  const q = params.get("q") || "";
  const rawMode = params.get("mode");
  const mode = rawMode === "title" || rawMode === "content" || rawMode === "attachment" ? rawMode : "all";
  const sourceId = params.get("sourceId") || "";
  const deduplicate = params.get("deduplicate") === "true";
  const folder = params.get("folder") || "";
  const kind = params.get("kind") || "";
  const format = params.get("format") || "";
  const [formats, setFormats] = useState<string[]>([]);
  useEffect(() => { let active = true; void api.documents.formats(sourceId || undefined).then(value => { if (active) setFormats(value.formats); }).catch(() => { if (active) setFormats([]); }); return () => { active = false; }; }, [sourceId]);
  const tag = params.get("tag") || "";
  const from = params.get("from") || "";
  const to = params.get("to") || "";
  const sort = params.get("sort") === "oldest" ? "oldest" : params.get("sort") === "newest" ? "newest" : q ? "relevance" : "newest";
  const previousReading = readPreference<{ id?: string; page?: number }>(`kb:last-document:${user?.id}:${sourceId}:${folder}`, {});
  const resumePage = !q && !kind && !format && !tag && !from && !to && !params.has("doc") ? previousReading.page : 1;
  const page = Math.max(1, Math.min(100000, Math.floor(Number(params.get("page")) || resumePage || 1)));
  const selectedId = params.get("doc");
  const [input, setInput] = useState(q);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [tags, setTags] = useState<Array<{ tag: string; count: number }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [viewName, setViewName] = useState("");
  const readerReturnRef = useRef<HTMLElement | null>(null);
  const readerReturnIdRef = useRef<string | null>(null);
  const [reload, setReload] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [listHidden, setListHidden] = useState(() => readPreference<boolean>(`kb:ui:list-hidden:${user?.id ?? "guest"}`, false) === true);
  useEffect(() => { if (user) writePreference(`kb:ui:list-hidden:${user.id}`, listHidden); }, [listHidden, user]);
  // On phones the folder tree lives in a bottom sheet so it never squeezes the document list.
  const compactFolders = useMediaQuery("(max-width: 899px)");
  const [folderOpen, setFolderOpen] = useState(false);
  const folderTriggerRef = useRef<HTMLButtonElement>(null);
  const folderCloseRef = useRef<HTMLButtonElement>(null);
  const folderDialogRef = useRef<HTMLDivElement>(null);
  const listScroll = useRef<HTMLDivElement>(null);
  const requestId = useRef(0);
  const loadedKey = useRef("");
  const setParamsRef = useRef(setParams);
  setParamsRef.current = setParams;
  const queryKey = JSON.stringify([q, mode, sourceId, folder, deduplicate, kind, format, tag, from, to, sort, page, reload]);
  const items = result?.items || [];
  const total = result?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentIndex = items.findIndex(item => item.id === selectedId);
  const activeFilters = [sourceId, folder, kind, format, tag, from, to].filter(Boolean).length;
  const heading = q ? "搜索结果" : sourceId ? sources.find(source => source.id === sourceId)?.name || "来源文档"
    : tag ? "#" + tag : kind === "article" ? "文章" : kind === "file" ? "专业文件" : from ? "最近添加" : "全部文档";
  const sourceName = sources.find(source => source.id === sourceId)?.name || "当前来源";

  useEffect(() => { setInput(q); }, [q]);
  useEffect(() => { setFolderOpen(false); }, [compactFolders, sourceId, folder]);
  useEffect(() => {
    let active = true;
    void api.sources.list().then(value => { if (active) setSources(value.sources); }).catch(() => undefined);
    void api.tags.list().then(value => { if (active) setTags(value.tags); }).catch(() => undefined);
    return () => { active = false; };
  }, [reload]);
  useEffect(() => {
    const id = ++requestId.current;
    setLoading(true); setError("");
    const shared = { deduplicate, folder: folder || undefined, mode, sourceId: sourceId || undefined, kind: kind || undefined, format: format || undefined, tag: tag || undefined,
      from: from || undefined, to: to || undefined, sort, page, pageSize: PAGE_SIZE };
    const promise = q ? api.search.query({ ...shared, q }) : api.documents.list(shared);
    void promise.then(value => {
      if (id !== requestId.current) return;
      const lastPage = Math.max(1, Math.ceil(value.total / PAGE_SIZE));
      if (page > lastPage) {
        setParamsRef.current(previous => { const next = new URLSearchParams(previous); next.set("page", String(lastPage)); next.delete("doc"); return next; }, { replace: true });
      }
      loadedKey.current = queryKey;
      setResult(value); listScroll.current?.scrollTo(0, 0);
    }).catch(reason => {
      if (id === requestId.current) { setError(reason instanceof Error ? reason.message : "加载失败，请重试"); setResult(null); }
    }).finally(() => { if (id === requestId.current) setLoading(false); });
    return () => { requestId.current++; };
  }, [q, mode, sourceId, folder, deduplicate, kind, format, tag, from, to, sort, page, reload, queryKey]);
  useEffect(() => { setDismissed(false); }, [q, mode, sourceId, folder, deduplicate, kind, format, tag, from, to, page]);
  useEffect(() => {
    if (!loading && loadedKey.current === queryKey && !selectedId && !dismissed && items.length && window.matchMedia("(min-width: 900px)").matches) {
      setParams(previous => { const next = new URLSearchParams(previous); next.set("doc", items.find(item => item.id === previousReading.id)?.id || items[0].id); if (page > 1) next.set("page", String(page)); return next; }, { replace: true });
    }
  }, [loading, selectedId, dismissed, items, queryKey, setParams]);
  useEffect(() => {
    document.getElementById("library-row-" + selectedId)?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);
  // Selecting a result refreshes the list, so the opener row can be replaced while the
  // reader is open. Keep the return-focus ref on the live row with the same id.
  useEffect(() => {
    if (!readerReturnIdRef.current || !selectedId) return;
    const liveRow = document.getElementById(readerReturnIdRef.current);
    if (liveRow) readerReturnRef.current = liveRow;
  }, [selectedId, loading, items]);

  const patch = useCallback((changes: Record<string, string | null>) => {
    setDismissed(false);
    setParams(previous => {
      const next = new URLSearchParams(previous); next.delete("page"); next.delete("doc"); next.delete("passage");
      if ("sourceId" in changes) next.delete("folder");
      for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key); }
      return next;
    });
  }, [setParams]);
  const closeFolderBrowser = useCallback((restoreFocus = true) => {
    setFolderOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => folderTriggerRef.current?.focus());
  }, []);
  const chooseFolder = (value: string | null) => {
    patch({ folder: value });
    if (compactFolders) closeFolderBrowser();
  };
  useEffect(() => {
    if (!compactFolders || !folderOpen) return;
    folderCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeFolderBrowser(); return; }
      if (event.key !== "Tab" || !folderDialogRef.current) return;
      const focusable = Array.from(folderDialogRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled):not([tabindex="-1"]), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )).filter(element => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      const inside = folderDialogRef.current.contains(document.activeElement);
      if (event.shiftKey && (!inside || document.activeElement === first)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (!inside || document.activeElement === last)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [compactFolders, folderOpen, closeFolderBrowser]);
  const selectDocument = (id: string) => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active?.closest(".library-list-column")) {
      readerReturnRef.current = active;
      readerReturnIdRef.current = active.closest<HTMLElement>(".library-row")?.id ?? null;
    } else if (!readerReturnRef.current?.isConnected) {
      const row = document.getElementById("library-row-" + id);
      readerReturnRef.current = row;
      readerReturnIdRef.current = row?.id ?? null;
    }
    writePreference(`kb:last-document:${user?.id}:${sourceId}:${folder}`, { id, page });
    setDismissed(false);
    setParams(previous => { const next = new URLSearchParams(previous); next.set("doc", id); next.delete("passage"); return next; });
  };
  const goToPage = (value: number) => {
    setDismissed(false);
    setParams(previous => { const next = new URLSearchParams(previous); next.set("page", String(value)); next.delete("doc"); return next; });
  };
  const reset = () => { setInput(""); setDismissed(false); setParams({}); };
  return <div className={"library-workspace " + (selectedId ? "has-selection " : "") + (listHidden ? "list-hidden" : "")}>
    <section className={"library-list-column " + (!selectedId || dismissed ? "wide-list" : "")} aria-label="文档列表" inert={compactFolders && selectedId ? true : undefined} onKeyDown={event => {
      if (compactFolders && (selectedId || folderOpen)) return;
      const target = event.target as HTMLElement;
      if (target.matches("input, textarea, select") || target.isContentEditable || !items.length || loading) return;
      // Header controls, inline folder buttons and links keep their own arrow-key behavior.
      // The mobile folder sheet is rendered inside this section, so its keys must never select a document behind it.
      const control = target.closest("button, a, [role='button']");
      if (control && !control.classList.contains("library-row")) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = event.key === "ArrowDown" ? Math.min(items.length - 1, currentIndex + 1) : Math.max(0, currentIndex - 1);
        selectDocument(items[next].id);
      }
    }}>
      <header className="library-list-header">
        <div className="library-heading"><div><span className="library-eyebrow">我的知识空间</span><h1>{heading}</h1></div>
          <div><button className="icon-button library-collapse-button" aria-label="隐藏文档列表" title="隐藏文档列表" onClick={() => setListHidden(true)}><PanelLeftClose size={16} /></button>
          <button className="icon-button" aria-label="保存当前筛选" title="保存筛选到此浏览器" onClick={() => { setViewName(q || heading); setSaveOpen(value => !value); }}><BookmarkPlus size={17} /></button>
          <button className="icon-button" aria-label="刷新文档" title="刷新文档" disabled={loading} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} className={loading ? "spin" : ""} /></button></div>
        </div>
        <form className="library-search" onSubmit={event => { event.preventDefault(); patch({ q: input.trim() || null }); }}>
          <Search size={17} /><input id="library-search" aria-label="搜索文档" placeholder="搜索标题、正文或附件…" value={input} onChange={event => setInput(event.target.value)} />
          {input && <button type="button" aria-label="清空搜索" onClick={() => { setInput(""); patch({ q: null }); }}><X size={14} /></button>}
          <button type="submit" className="library-search-submit" aria-label="执行搜索"><ChevronRight size={17} /></button>
        </form>
        <div className="library-quick-controls">
          <label className="duplicate-toggle"><input type="checkbox" checked={deduplicate} onChange={event => patch({ deduplicate: event.target.checked ? "true" : null })} />折叠重复正文</label>
          <select aria-label="搜索范围" value={mode} onChange={event => patch({ mode: event.target.value === "all" ? null : event.target.value })}>
            <option value="all">全部内容</option><option value="title">仅标题</option><option value="content">正文</option><option value="attachment">附件</option>
          </select>
          <button className={filtersOpen || activeFilters ? "active" : ""} aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}><SlidersHorizontal size={13} />筛选{activeFilters > 0 && <b>{activeFilters}</b>}</button>
          {(q || activeFilters || mode !== "all") && <button className="library-reset" onClick={reset}>重置</button>}
        </div>
        {filtersOpen && <div className="library-filter-panel">
          <label>来源<select value={sourceId} onChange={event => patch({ sourceId: event.target.value || null })}><option value="">全部来源</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
          <label>文件格式<select value={format} onChange={event => patch({ format: event.target.value || null })}><option value="">全部格式</option>{[...new Set([...formats, ...(format ? [format] : [])])].map(value => <option key={value} value={value}>{value === "markdown" ? "Markdown" : value.toUpperCase()}</option>)}</select></label>
          <label className="filter-full">标签<select value={tag} onChange={event => patch({ tag: event.target.value || null })}><option value="">全部标签</option>{tags.map(item => <option key={item.tag} value={item.tag}>{item.tag}</option>)}</select></label>
          <label>开始日期<input aria-label="开始日期" type="date" value={from} onChange={event => patch({ from: event.target.value || null })} /></label>
          <label>结束日期<input aria-label="结束日期" type="date" value={to} min={from || undefined} onChange={event => patch({ to: event.target.value || null })} /></label>
        </div>}
        {saveOpen && <form className="save-view-form" onSubmit={event => {
          event.preventDefault();
          if (!user || !viewName.trim()) return;
          try {
            const views = loadSavedViews(user.id);
            const query = savedQuery(params);
            const remaining = views.filter(view => view.query !== query);
            storeSavedViews(user.id, [{ id: Date.now().toString(36), name: viewName.trim().slice(0, 40), query }, ...remaining]);
            setSaveOpen(false); toast("筛选已保存到左侧导航", "success");
          } catch { toast("浏览器暂时无法保存筛选", "error"); }
        }}><input aria-label="筛选名称" placeholder="为这个筛选起个名字" value={viewName} maxLength={40} onChange={event => setViewName(event.target.value)} /><button className="btn btn-primary btn-sm" disabled={!viewName.trim()}>保存</button><button type="button" className="icon-button" aria-label="取消保存筛选" onClick={() => setSaveOpen(false)}><X size={14} /></button></form>}
        {sourceId && !compactFolders && <FolderNavigation key={sourceId} sourceId={sourceId} userId={user?.id || ""} selected={folder} reload={reload}
          onSelect={chooseFolder} />}
        {sourceId && <Link className="folder-ask" to={"/chat?sourceId=" + encodeURIComponent(sourceId) + (folder ? "&folder=" + encodeURIComponent(folder) : "")}>对{folder ? "当前文件夹及子目录" : "当前来源"}提问 →</Link>}
        {sourceId && !compactFolders && <nav className="folder-breadcrumb" aria-label="当前目录"><button onClick={() => patch({ folder: null })}>{sources.find(source => source.id === sourceId)?.name || "来源"}</button>{folder.split("/").filter(Boolean).map((part, index, parts) => <span key={index}> / <button onClick={() => patch({ folder: parts.slice(0, index + 1).join("/") })}>{part}</button></span>)}</nav>}
        <div className="library-list-meta"><span>{loading ? "正在查找…" : formatNumber(total) + " 篇资料"}{q && <strong> · “{q}”</strong>}</span>
          <label><ArrowDownWideNarrow size={12} /><select aria-label="排序方式" value={sort} onChange={event => patch({ sort: event.target.value })}>
            {q && <option value="relevance">相关度</option>}<option value="newest">最新优先</option><option value="oldest">最早优先</option>
          </select></label>
        </div>
      </header>
      {sourceId && compactFolders && <div className="folder-mobile-bar">
        <button type="button" className="folder-mobile-trigger" ref={folderTriggerRef}
          aria-haspopup="dialog" aria-expanded={folderOpen} aria-controls={folderOpen ? "folder-browser" : undefined}
          onClick={() => setFolderOpen(true)}>
          <FolderOpen size={16} aria-hidden="true" />
          <span className="folder-mobile-trigger-label"><span>文件夹</span><strong>{folder ? folder.split("/").filter(Boolean).join(" / ") : "全部文件夹"}</strong></span>
          <span className="folder-mobile-trigger-action">切换<ChevronDown size={14} aria-hidden="true" /></span>
        </button>
      </div>}
      <div className="library-items" ref={listScroll} role="listbox" aria-label="知识库文档" aria-busy={loading} tabIndex={0}>
        {loading ? <div className="library-list-skeleton">{[1,2,3,4,5,6].map(value => <div key={value}><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>)}</div>
          : error ? <div className="library-empty" role="alert"><AlertCircle size={26} /><h2>资料暂时没能加载</h2><p>{error}</p><button className="btn btn-ghost btn-sm" onClick={() => setReload(value => value + 1)}>重新加载</button></div>
          : !items.length ? <div className="library-empty"><FolderOpen size={29} /><h2>{q || activeFilters ? "没有匹配的资料" : "把你的知识连接到这里"}</h2><p>{q || activeFilters ? "试试更短的关键词，或调整筛选条件。" : "接入 Cubox、NAS、语雀或扫描全能王，文章与文档就会出现在这里。"}</p>{q || activeFilters ? <button className="btn btn-ghost btn-sm" onClick={reset}>清除筛选</button> : <Link to="/sources" className="btn btn-primary btn-sm">添加信息来源</Link>}</div>
          : items.map(item => {
            const excerpt = cleanExcerpt(item.snippet, item.title);
            const selected = selectedId === item.id;
            return <button type="button" role="option" aria-selected={selected} id={"library-row-" + item.id} key={item.id}
              className={"library-row " + (selected ? "selected" : "")} onClick={() => selectDocument(item.id)}>
              <div className="library-row-top"><span className={"document-type-icon " + (item.kind === "article" ? "article" : "")}>{item.kind === "article" ? <BookOpen size={15} /> : <FileText size={15} />}</span>
                <span className="library-row-type">{documentTypeLabel(item)}</span><time>{formatDate(item.sourceCreatedAt || item.publishedAt || item.updatedAt)}</time></div>
              <h2><Highlight text={item.title} terms={result?.terms || []} /></h2>
              <p>{excerpt ? <Highlight text={excerpt} terms={result?.terms || []} /> : <span className="library-metadata-only">{item.kind === "file" ? "文件信息 · 暂无正文摘要" : "打开查看这条资料"}</span>}</p>
              <div className="library-row-bottom"><span><i className={"source-dot " + (item.kind === "article" ? "violet" : "")} />{item.sourceName}</span>{!!item.duplicateCount && <span className="row-tag">相同正文 {item.duplicateCount + 1} 份</span>}{item.tags[0] && <span className="row-tag">#{item.tags[0]}</span>}{selected && <span className="reading-indicator">阅读中</span>}</div>
            </button>;
          })}
      </div>
      <footer className="library-list-footer"><span>{totalPages > 1 ? page + " / " + totalPages + " 页" : "↑ ↓ 切换文档"}</span><span>{items.length > 0 && (page - 1) * PAGE_SIZE + 1} {items.length > 0 && "— " + Math.min(page * PAGE_SIZE, total)}</span>
        <div><button aria-label="上一页" disabled={page <= 1 || loading} onClick={() => goToPage(page - 1)}><ChevronLeft size={15} /></button><button aria-label="下一页" disabled={page >= totalPages || loading} onClick={() => goToPage(page + 1)}><ChevronRight size={15} /></button></div>
      </footer>
      {sourceId && compactFolders && folderOpen && <div className="folder-nav-layer">
        <button type="button" className="folder-browser-scrim" aria-label="关闭文件夹浏览" tabIndex={-1} onClick={() => closeFolderBrowser()} />
        <div className="folder-browser-panel" id="folder-browser" role="dialog" aria-modal="true" aria-labelledby="folder-browser-title" ref={folderDialogRef}>
          <div className="folder-browser-mobile-head">
            <div><span className="folder-browser-kicker">{sourceName}</span><h2 id="folder-browser-title">选择文件夹</h2></div>
            <button type="button" className="icon-button" ref={folderCloseRef} aria-label="关闭文件夹浏览" onClick={() => closeFolderBrowser()}><X size={18} /></button>
          </div>
          <FolderNavigation key={sourceId} sourceId={sourceId} userId={user?.id || ""} selected={folder} reload={reload} onSelect={chooseFolder} />
        </div>
      </div>}
    </section>
    <ReaderPane folder={folder} query={q} passage={params.get("passage") || ""} id={selectedId} listHidden={listHidden} returnFocusRef={readerReturnRef}
      onToggleList={() => setListHidden(value => !value)} onClose={() => {
        setDismissed(true);
        if (listHidden) setListHidden(false);
        setParams(previous => { const next = new URLSearchParams(previous); next.delete("doc"); return next; }, { replace: true });
      }} onPrevious={currentIndex > 0 ? () => selectDocument(items[currentIndex - 1].id) : undefined}
      onNext={currentIndex >= 0 && currentIndex < items.length - 1 ? () => selectDocument(items[currentIndex + 1].id) : undefined}
      onTag={value => patch({ tag: value })} />
  </div>;
}
