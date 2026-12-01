import { useMemo, useRef, useState } from 'react';
import type { JournalStore } from '../useJournal';
import type { useToasts } from '../lib/toasts';
import { Modal } from './Modal';
import { InlineAlert } from './EmptyState';
import { Icon } from './icons';
import { ShelfPicker } from './ShelfPicker';
import { looksLikeEpub } from '../lib/epub';
import type { EpubMetadata } from '../lib/epub';
import { extractEpubMetadata } from '../lib/epub';
import { readEpubFile, saveBookBytes } from '../lib/bookFiles';
import { uploadBookBytes } from '../lib/api';
import { enqueueUpload } from '../lib/bookUploadQueue';
import { lookupMetadata } from '../lib/bookLookup';
import { MetadataLookup } from './MetadataLookup';
import type { BookMetadata } from '../lib/bookLookup';
import { DEFAULT_BOOK_COLOR } from '../lib/colors';

/** One file waiting in the bulk review list. */
interface BulkItem {
  key: string;
  file: File;
  title: string;
  author: string;
  /** Blob URL of the cover embedded in the EPUB, when it has one. */
  coverUrl?: string;
  publisher?: string;
  status: 'ready' | 'error' | 'added';
  /** Why the file was rejected, or what the lookup filled, phrased for the reader. */
  note?: string;
}

const CLOUD_COPY_FAILED =
  'The book was added, but its cloud copy failed. It stays readable on this device and will retry when you are online.';

/**
 * Add a book. Three paths that end in the same place:
 *  - drop one EPUB and its metadata is read from the file
 *  - drop several EPUBs, review the list, and each book's missing details
 *    are filled from the Open Library as it is added
 *  - type it in by hand, as before
 * All let you choose a shelf, because a book always lands somewhere.
 */
export function UploadBookModal({
  store,
  onClose,
  onSaved,
  notify,
}: {
  store: JournalStore;
  onClose: () => void;
  onSaved: (id: string) => void;
  notify: ReturnType<typeof useToasts>['notify'];
}) {
  const [mode, setMode] = useState<'file' | 'manual'>('file');
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{
    file: File;
    metadata: EpubMetadata;
    coverUrl?: string;
  } | null>(null);

  // Bulk state: null while adding a single book, a list while reviewing files.
  const [bulk, setBulk] = useState<BulkItem[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkStage, setBulkStage] = useState<'reading' | 'adding' | null>(null);
  const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });
  const [bulkLookup, setBulkLookup] = useState(true);
  const bulkKey = useRef(0);

  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [totalPages, setTotalPages] = useState('');
  const [shelfId, setShelfId] = useState<string | undefined>(undefined);
  const [coverUrl, setCoverUrl] = useState('');
  const [publishedYear, setPublishedYear] = useState('');
  const [isbn, setIsbn] = useState('');

  const shelves = useMemo(
    () => [...store.data.shelves].sort((a, b) => a.sortOrder - b.sortOrder),
    [store.data.shelves],
  );

  /**
   * Applies a web match to the pending book, filling only empty fields.
   * The EPUB's own metadata has already had first claim on title and author,
   * so the lookup here tops up publisher, year, ISBN and cover.
   */
  const applyLookup = (m: BookMetadata): string => {
    const filled: string[] = [];
    if (!coverUrl.trim() && m.coverUrl) {
      setCoverUrl(m.coverUrl);
      filled.push('cover');
    }
    if (publishedYear.trim() === '' && m.publishedYear != null) {
      setPublishedYear(String(m.publishedYear));
      filled.push('year');
    }
    if (!isbn.trim() && m.isbn) {
      setIsbn(m.isbn);
      filled.push('ISBN');
    }
    return filled.join(', ');
  };

  /**
   * Saves one EPUB-backed book for good: the record, the local bytes, and the
   * background copy to cloud storage. Shared by the single-file and bulk paths
   * so the two can never drift apart on what "added" means.
   */
  const saveFileBook = async (
    file: File,
    fields: {
      title: string;
      author: string;
      coverUrl?: string;
      publisher?: string;
      totalPages?: number;
      publishedYear?: number;
      isbn?: string;
    },
  ): Promise<string> => {
    const size = file.size;
    const book = store.addBook({
      title: fields.title.trim() || file.name.replace(/\.epub$/i, ''),
      author: fields.author.trim() || 'Unknown author',
      status: 'want-to-read',
      currentPage: 0,
      totalPages: fields.totalPages,
      genres: [],
      color: DEFAULT_BOOK_COLOR,
      shelfId,
      coverUrl: fields.coverUrl?.trim() || undefined,
      publishedYear: fields.publishedYear,
      isbn: fields.isbn?.trim() || undefined,
      file: { kind: 'epub', fileName: file.name, size, storage: 'local' },
    });
    // The EPUB's own metadata block may know the publisher even before any
    // web lookup; it is the more authoritative source, so it is taken as-is.
    if (fields.publisher?.trim()) {
      store.updateBook(book.id, { publisher: fields.publisher.trim() });
    }
    // Bytes are stored under the book id so a duplicate title cannot collide.
    const bytes = await readEpubFile(file);
    await saveBookBytes(book.id, bytes);
    // The library copy is a background favour, never the add's critical path:
    // offline it simply does not happen yet, and the book stays fully readable.
    // But a failed copy must not be silent — the reader would believe the book
    // is backed up when it is not — so the failure is announced.
    // Queued before the first attempt: if this upload fails, or the tab
    // closes before it finishes, the retry engine still owes the cloud copy.
    enqueueUpload(book.id);
    void uploadBookBytes(book.id, bytes).then((result) => {
      if (!result.ok) {
        notify(CLOUD_COPY_FAILED, { tone: 'danger', duration: 8000 });
        return;
      }
      // No "still exists" guard here on purpose: `store.data` in this closure
      // is the render-time snapshot, which predates addBook, so the book is
      // never in it and the guard always fired — the upload's sha256 never
      // reached the record, and with it the cross-device read path. updateBook
      // itself maps over current state and no-ops if the book is gone.
      store.updateBook(book.id, {
        file: {
          kind: 'epub',
          fileName: file.name,
          size,
          storage: 'local',
          sha256: result.data.sha256,
          uploadedAt: Date.now(),
        },
      });
    }).catch(() => {
      notify(CLOUD_COPY_FAILED, { tone: 'danger', duration: 8000 });
    });
    return book.id;
  };

  /** A file that would land as an indistinguishable second row of an existing book. */
  const findDuplicate = (candidateTitle: string, fileName: string) =>
    store.data.books.find(
      (b) =>
        b.title.trim().toLowerCase() === candidateTitle.toLowerCase() &&
        (b.file?.fileName ?? '').toLowerCase() === fileName.toLowerCase(),
    );

  const handleFile = async (file: File) => {
    setError('');
    const check = looksLikeEpub(file.name, file.size);
    if (!check.ok) {
      setError(check.reason);
      return;
    }
    setBusy(true);
    try {
      const bytes = await readEpubFile(file);
      const metadata = await extractEpubMetadata(bytes);
      const candidateTitle = (metadata.title ?? file.name.replace(/\.epub$/i, '')).trim();
      // The same book uploaded twice creates two indistinguishable rows; it is
      // almost always a double download rather than a second copy.
      const existing = findDuplicate(candidateTitle, file.name);
      if (existing) {
        setError(`“${candidateTitle}” is already in your library.`);
        setBusy(false);
        return;
      }
      let blobUrl: string | undefined;
      if (metadata.cover) {
        const copy = new Uint8Array(metadata.cover.bytes);
        const blob = new Blob([copy.buffer as ArrayBuffer], { type: metadata.cover.mime });
        blobUrl = URL.createObjectURL(blob);
      }
      setPending({ file, metadata, coverUrl: blobUrl });
      setTitle(candidateTitle);
      setAuthor(metadata.author ?? '');
      setCoverUrl('');
      setPublishedYear('');
      setIsbn('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read that EPUB.');
      setPending(null);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Reads every dropped file into the bulk review list.
   *
   * Files are parsed one at a time so a hundred dropped EPUBs do not hold a
   * hundred buffers at once; each row appears as soon as its own parse ends.
   * Rejected files stay in the list with their reason, so a bad file in a
   * batch never silently disappears.
   */
  const handleFiles = async (files: File[]) => {
    if (files.length === 0) return;
    if (files.length === 1) {
      await handleFile(files[0]);
      return;
    }
    setError('');
    setPending(null);
    setBulk([]);
    setBulkStage('reading');
    setBulkProgress({ done: 0, total: files.length });
    const batchNames = new Set<string>();
    for (const [index, file] of files.entries()) {
      const item: BulkItem = {
        key: `bulk-${bulkKey.current++}`,
        file,
        title: file.name.replace(/\.epub$/i, ''),
        author: '',
        status: 'ready',
      };
      const check = looksLikeEpub(file.name, file.size);
      if (!check.ok) {
        item.status = 'error';
        item.note = check.reason;
      } else if (batchNames.has(file.name.toLowerCase())) {
        item.status = 'error';
        item.note = 'The same file appears twice in this batch.';
      } else {
        try {
          const bytes = await readEpubFile(file);
          const metadata = await extractEpubMetadata(bytes);
          const candidateTitle = (metadata.title ?? file.name.replace(/\.epub$/i, '')).trim();
          if (batchNames.has(candidateTitle.toLowerCase())) {
            item.status = 'error';
            item.note = `“${candidateTitle}” appears twice in this batch.`;
          } else if (findDuplicate(candidateTitle, file.name)) {
            item.status = 'error';
            item.note = `“${candidateTitle}” is already in your library.`;
          } else {
            item.title = candidateTitle;
            item.author = metadata.author ?? '';
            item.publisher = metadata.publisher?.trim() || undefined;
            if (metadata.cover) {
              const copy = new Uint8Array(metadata.cover.bytes);
              const blob = new Blob([copy.buffer as ArrayBuffer], { type: metadata.cover.mime });
              item.coverUrl = URL.createObjectURL(blob);
            }
            batchNames.add(file.name.toLowerCase());
            batchNames.add(candidateTitle.toLowerCase());
          }
        } catch (err) {
          item.status = 'error';
          item.note = err instanceof Error ? err.message : 'Could not read that EPUB.';
        }
      }
      // Append row by row: the list grows while the reader watches.
      setBulk((current) => [...(current ?? []), item]);
      setBulkProgress({ done: index + 1, total: files.length });
    }
    setBulkStage(null);
  };

  const patchBulk = (key: string, patch: Partial<BulkItem>) => {
    setBulk((current) =>
      current?.map((item) => (item.key === key ? { ...item, ...patch } : item)) ?? null,
    );
  };

  const removeBulk = (key: string) => {
    setBulk((current) => current?.filter((item) => item.key !== key) ?? null);
  };

  const readyCount = bulk?.filter((item) => item.status === 'ready').length ?? 0;

  /**
   * Adds every ready book in the list, one at a time.
   *
   * The metadata filler runs here per book: the Open Library is asked with the
   * file's own title and author, and only the fields the EPUB left empty are
   * filled — the file's word stays first on everything it knew. A book whose
   * lookup or save fails is marked in place; the rest of the batch carries on.
   */
  const submitBulk = async () => {
    const items = (bulk ?? []).filter((item) => item.status === 'ready');
    if (items.length === 0) return;
    setBulkBusy(true);
    setBulkStage('adding');
    setBulkProgress({ done: 0, total: items.length });
    let added = 0;
    let failed = 0;
    for (const [index, item] of items.entries()) {
      setBulkProgress({ done: index, total: items.length });
      const filled: string[] = [];
      let year = '';
      let isbnValue = '';
      let cover = '';
      if (bulkLookup) {
        const outcome = await lookupMetadata(item.title, item.author);
        const match = outcome.ok ? outcome.matches[0] : undefined;
        if (match) {
          if (match.publishedYear != null) {
            year = String(match.publishedYear);
            filled.push('year');
          }
          if (match.isbn) {
            isbnValue = match.isbn;
            filled.push('ISBN');
          }
          if (!item.coverUrl && match.coverUrl) {
            cover = match.coverUrl;
            filled.push('cover');
          }
        }
      }
      try {
        await saveFileBook(item.file, {
          title: item.title,
          author: item.author,
          coverUrl: item.coverUrl ?? cover,
          publisher: item.publisher,
          publishedYear: year ? Number.parseInt(year, 10) : undefined,
          isbn: isbnValue || undefined,
        });
        added += 1;
        patchBulk(item.key, {
          status: 'added',
          note: filled.length ? `Added · filled ${filled.join(', ')}` : 'Added',
        });
      } catch (err) {
        failed += 1;
        patchBulk(item.key, {
          status: 'error',
          note: err instanceof Error ? err.message : 'Could not save that book.',
        });
      }
    }
    setBulkProgress({ done: items.length, total: items.length });
    setBulkBusy(false);
    setBulkStage(null);
    if (added > 0) {
      notify(
        failed > 0
          ? `Added ${added} ${added === 1 ? 'book' : 'books'}; ${failed} failed.`
          : `Added ${added} ${added === 1 ? 'book' : 'books'}.`,
      );
      setBulk(null);
      onClose();
    } else if (failed > 0) {
      notify('No books could be added from this batch.', { tone: 'danger' });
    }
  };

  const submitFile = async () => {
    if (!pending) return;
    setBusy(true);
    setError('');
    try {
      const id = await saveFileBook(pending.file, {
        title,
        author,
        coverUrl,
        publisher: pending.metadata.publisher?.trim() || undefined,
        totalPages: totalPages ? Number.parseInt(totalPages, 10) || undefined : undefined,
        publishedYear: publishedYear ? Number.parseInt(publishedYear, 10) || undefined : undefined,
        isbn: isbn.trim() || undefined,
      });
      notify(`Added “${title.trim() || pending.file.name.replace(/\.epub$/i, '')}”`);
      onSaved(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save that book.');
    } finally {
      setBusy(false);
    }
  };

  const submitManual = (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError('Give the book a title.');
      return;
    }
    const book = store.addBook({
      title: title.trim(),
      author: author.trim() || 'Unknown author',
      status: 'want-to-read',
      currentPage: 0,
      totalPages: totalPages ? Number.parseInt(totalPages, 10) : undefined,
      genres: [],
      color: DEFAULT_BOOK_COLOR,
      shelfId,
      coverUrl: coverUrl.trim() || undefined,
      publishedYear: publishedYear ? Number.parseInt(publishedYear, 10) || undefined : undefined,
      isbn: isbn.trim() || undefined,
    });
    notify(`Added “${book.title}”`);
    onSaved(book.id);
  };

  const dropzone = (
    <div
      className={`dropzone ${dragOver ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer.files ?? []);
        if (files.length > 0) void handleFiles(files);
      }}
    >
      <Icon name="import" size={24} className="dropzone-icon" />
      <p className="dropzone-lead">
        {busy || bulkStage === 'reading'
          ? 'Reading the files…'
          : 'Drop one or more EPUBs here'}
      </p>
      <label className="btn btn-primary file-label">
        Choose EPUBs
        <input
          type="file"
          accept=".epub,application/epub+zip"
          multiple
          className="visually-hidden"
          disabled={busy || bulkStage === 'reading'}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) void handleFiles(files);
            e.target.value = '';
          }}
        />
      </label>
      <p className="muted dropzone-help">
        DRM-free EPUBs only; drop a whole folder&rsquo;s worth at once. Title, author and cover are
        read from each book itself. While online, a copy is kept in your private cloud storage so
        your other devices can read them too.
      </p>
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );

  const bulkReview = (
    <div className="bulk">
      <p className="bulk-summary muted">
        {bulkStage === 'reading'
          ? `Reading ${bulkProgress.done} of ${bulkProgress.total}…`
          : `${readyCount} ${readyCount === 1 ? 'book' : 'books'} ready${
              (bulk?.length ?? 0) > readyCount
                ? ` · ${bulk!.length - readyCount} skipped`
                : ''
            }`}
      </p>

      <ul className="bulk-list">
        {(bulk ?? []).map((item) => (
          <li key={item.key} className={`bulk-row bulk-row-${item.status}`}>
            {item.coverUrl ? (
              <img className="bulk-thumb" src={item.coverUrl} alt="" />
            ) : (
              <span className="bulk-thumb bulk-thumb-empty" aria-hidden="true">
                <Icon name="shelf" size={16} />
              </span>
            )}
            <div className="bulk-fields">
              {item.status === 'ready' && !bulkBusy ? (
                <>
                  <input
                    className="input bulk-title-input"
                    aria-label={`Title for ${item.file.name}`}
                    value={item.title}
                    onChange={(e) => patchBulk(item.key, { title: e.target.value })}
                  />
                  <input
                    className="input bulk-author-input"
                    aria-label={`Author for ${item.file.name}`}
                    placeholder="Unknown author"
                    value={item.author}
                    onChange={(e) => patchBulk(item.key, { author: e.target.value })}
                  />
                </>
              ) : (
                <>
                  <span className="bulk-title">{item.title}</span>
                  <span className="muted">{item.author || 'Unknown author'}</span>
                </>
              )}
              {item.note && (
                <span className={item.status === 'error' ? 'bulk-note bulk-note-error' : 'bulk-note'}>
                  {item.status === 'added' && <Icon name="check" size={12} />}
                  {item.note}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-small bulk-remove"
              aria-label={`Remove ${item.file.name} from the batch`}
              onClick={() => removeBulk(item.key)}
              disabled={bulkBusy}
            >
              <Icon name="close" size={12} />
            </button>
          </li>
        ))}
      </ul>

      <label className="check bulk-lookup-toggle">
        <input
          type="checkbox"
          checked={bulkLookup}
          disabled={bulkBusy}
          onChange={(e) => setBulkLookup(e.target.checked)}
        />
        Fill missing details (year, ISBN, cover) from the Open Library
      </label>

      <div className="field">
        <span className="field-label">Shelf for the whole batch</span>
        <ShelfPicker shelves={shelves} value={shelfId} onChange={setShelfId} />
      </div>

      {bulkStage === 'adding' && (
        <p className="muted bulk-progress" role="status">
          Adding {Math.min(bulkProgress.done + 1, bulkProgress.total)} of {bulkProgress.total}…
        </p>
      )}

      <div className="form-actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setBulk(null);
            setError('');
          }}
          disabled={bulkBusy}
        >
          Choose different files
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void submitBulk()}
          disabled={bulkBusy || bulkStage === 'reading' || readyCount === 0}
        >
          {bulkStage === 'adding'
            ? 'Adding…'
            : `Add ${readyCount} ${readyCount === 1 ? 'book' : 'books'}`}
        </button>
      </div>
    </div>
  );

  return (
    <Modal title="Add a book" onClose={onClose} wide>
      <div className="segmented" role="group" aria-label="How to add the book">
        <button
          type="button"
          className={mode === 'file' ? 'segment active' : 'segment'}
          aria-pressed={mode === 'file'}
          onClick={() => setMode('file')}
        >
          <Icon name="import" size={14} /> From an EPUB
        </button>
        <button
          type="button"
          className={mode === 'manual' ? 'segment active' : 'segment'}
          aria-pressed={mode === 'manual'}
          onClick={() => setMode('manual')}
        >
          <Icon name="edit" size={14} /> By hand
        </button>
      </div>

      {mode === 'file' ? (
        bulk ? (
          bulkReview
        ) : pending ? (
          <div className="file-preview">
            <div className="file-preview-head">
              {pending.coverUrl ? (
                <img className="file-cover" src={pending.coverUrl} alt="" />
              ) : (
                <div className="file-cover file-cover-empty" aria-hidden="true">
                  <Icon name="shelf" size={22} />
                </div>
              )}
              <div className="file-facts">
                <p className="file-name">{pending.file.name}</p>
                <p className="muted">
                  {(pending.file.size / 1024 / 1024).toFixed(1)} MB ·{' '}
                  {pending.metadata.spineItems > 0
                    ? `${pending.metadata.spineItems} chapters`
                    : 'chapter count unknown'}
                </p>
                {pending.metadata.language && (
                  <p className="muted">Language {pending.metadata.language}</p>
                )}
              </div>
            </div>

            <div className="field">
              <label htmlFor="up-title">Title</label>
              <input
                id="up-title"
                className="input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="up-author">Author</label>
                <input
                  id="up-author"
                  className="input"
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                />
              </div>
              <div className="field field-small">
                <label htmlFor="up-pages">Pages</label>
                <input
                  id="up-pages"
                  className="input numeric"
                  type="number"
                  min={0}
                  value={totalPages}
                  onChange={(e) => setTotalPages(e.target.value)}
                />
              </div>
            </div>

            <MetadataLookup
              queryTitle={title}
              queryAuthor={author}
              onApply={applyLookup}
            />

            <div className="field-row">
              <div className="field field-small">
                <label htmlFor="up-year">Published</label>
                <input
                  id="up-year"
                  className="input numeric"
                  type="number"
                  min={1450}
                  max={new Date().getFullYear() + 1}
                  value={publishedYear}
                  onChange={(e) => setPublishedYear(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="up-isbn">ISBN</label>
                <input
                  id="up-isbn"
                  className="input"
                  value={isbn}
                  onChange={(e) => setIsbn(e.target.value)}
                  placeholder="978…"
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="up-cover">Cover URL</label>
              <input
                id="up-cover"
                className="input"
                value={coverUrl}
                onChange={(e) => setCoverUrl(e.target.value)}
                placeholder="https://covers.openlibrary.org/…"
              />
            </div>

            <div className="field">
              <span className="field-label">Shelf</span>
              <ShelfPicker shelves={shelves} value={shelfId} onChange={setShelfId} />
            </div>

            {error && <InlineAlert>{error}</InlineAlert>}

            <div className="form-actions">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setPending(null);
                  setError('');
                }}
              >
                Choose another file
              </button>
              <button type="button" className="btn btn-primary" onClick={submitFile} disabled={busy}>
                {busy ? 'Adding…' : 'Add book'}
              </button>
            </div>
          </div>
        ) : (
          dropzone
        )
      ) : (
        <form className="form" onSubmit={submitManual} noValidate>
          <div className="field">
            <label htmlFor="mb-title">Title</label>
            <input
              id="mb-title"
              className="input"
              value={title}
              autoFocus
              onChange={(e) => {
                setTitle(e.target.value);
                setError('');
              }}
            />
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="mb-author">Author</label>
              <input
                id="mb-author"
                className="input"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
              />
            </div>
            <div className="field field-small">
              <label htmlFor="mb-pages">Pages</label>
              <input
                id="mb-pages"
                className="input numeric"
                type="number"
                min={0}
                value={totalPages}
                onChange={(e) => setTotalPages(e.target.value)}
              />
            </div>
          </div>

          <MetadataLookup
            queryTitle={title}
            queryAuthor={author}
            onApply={applyLookup}
          />

          <div className="field-row">
            <div className="field field-small">
              <label htmlFor="mb-year">Published</label>
              <input
                id="mb-year"
                className="input numeric"
                type="number"
                min={1450}
                max={new Date().getFullYear() + 1}
                value={publishedYear}
                onChange={(e) => setPublishedYear(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="mb-isbn">ISBN</label>
              <input
                id="mb-isbn"
                className="input"
                value={isbn}
                onChange={(e) => setIsbn(e.target.value)}
                placeholder="978…"
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="mb-cover">Cover URL</label>
            <input
              id="mb-cover"
              className="input"
              value={coverUrl}
              onChange={(e) => setCoverUrl(e.target.value)}
              placeholder="https://covers.openlibrary.org/…"
            />
          </div>

          <div className="field">
            <span className="field-label">Shelf</span>
            <ShelfPicker shelves={shelves} value={shelfId} onChange={setShelfId} />
          </div>
          {error && <InlineAlert>{error}</InlineAlert>}
          <div className="form-actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary">
              Add book
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
