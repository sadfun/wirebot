/**
 * The Skills tab: the skills every agent shares (Wirebot's built-in ones and
 * the user's), a searchable list, and a skill's SKILL.md instructions with
 * its bundled files. Phones use Instructions/Files tabs; desktop shows the
 * instructions beside an expandable file tree.
 */
import {
  BookOpen,
  ChevronRight,
  File,
  FileText,
  Folder,
  type LucideIcon,
  Sparkles,
} from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { SharedSkill } from "../agents/shared.js";
import type { SkillDirectory, SkillDirectoryEntry, SkillFile } from "../agents/skill-browser.js";
import { call } from "./api.js";
import { cn } from "./cn.js";
import { useAppData } from "./data.js";
import { Sheet } from "./dialogs.js";
import { ContentHeader, LoadingTab, Page, SplitView, useDesktop } from "./layout.js";
import { routeLink, useRoute } from "./route.js";
import { type AsyncState, messageOf, useAsync } from "./shared.js";
import {
  Badge,
  Banner,
  Group,
  Hint,
  IconTile,
  Placeholder,
  RowButton,
  RowLink,
  SearchField,
  Segmented,
  Spinner,
} from "./ui.js";

const skillsPage = { label: "Skills", route: { tab: "skills" } } as const;

export function SkillsTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const { value: skills, error, load } = useAppData().skills;
  const [query, setQuery] = useState("");
  const selectedName = route.detail;
  if (skills === undefined) {
    return (
      <LoadingTab
        loading="Loading skills"
        description="Reading the shared skills…"
        error={error}
        failed="Couldn’t load skills"
        onRetry={() => void load()}
      />
    );
  }
  const selected = skills.find((skill) => skill.name === selectedName);
  // A desktop has room for one beside the list, so the first is open from the start.
  const active = selected ?? (desktop && selectedName === undefined ? skills[0] : undefined);
  const search = (
    <SearchField
      placeholder="Search skills"
      aria-label="Search skills"
      value={query}
      onChange={(event) => setQuery(event.currentTarget.value)}
    />
  );
  const rows = filterSkills(skills, query).map((skill) => (
    <RowLink
      key={skill.name}
      className="row-skill"
      aria-current={skill === active ? "page" : undefined}
      before={<SkillIcon skill={skill} />}
      label={
        <>
          {skill.name}
          {skill.builtIn ? <Badge tone="accent">Built-in</Badge> : undefined}
        </>
      }
      detail={skill.description}
      chevron={!desktop}
      {...routeLink({ tab: "skills", detail: skill.name })}
    />
  ));
  const noMatch = <Hint>No skills match “{query}”.</Hint>;
  const missing = (
    <Placeholder
      icon={Sparkles}
      header="Skill not found"
      description={`“${selectedName}” is not among the shared skills.`}
    />
  );

  if (desktop) {
    return (
      <SplitView
        header={search}
        list={
          skills.length === 0 ? <Hint>No skills yet.</Hint> : rows.length === 0 ? noMatch : rows
        }
        footer={
          <Hint className="listCol-footer">
            <SkillsFolderNote />
          </Hint>
        }
      >
        {active !== undefined ? (
          <SkillDetailDesktop key={active.name} skill={active} />
        ) : (
          <div className="paneBody">
            {selectedName !== undefined ? (
              missing
            ) : (
              <Placeholder
                icon={Sparkles}
                header="No skills yet"
                description={<SkillsFolderNote />}
              />
            )}
          </div>
        )}
      </SplitView>
    );
  }
  if (selected !== undefined) return <SkillDetailMobile key={selected.name} skill={selected} />;
  if (selectedName !== undefined) {
    return (
      <Page title={selectedName} back={skillsPage}>
        {missing}
      </Page>
    );
  }
  return (
    <Page title="Skills" subtitle={`${skills.length} shared by every provider`}>
      {search}
      {skills.length === 0 ? (
        <Placeholder icon={Sparkles} header="No skills yet" />
      ) : rows.length === 0 ? (
        noMatch
      ) : (
        <Group>{rows}</Group>
      )}
      <Hint>
        <SkillsFolderNote />
      </Hint>
    </Page>
  );
}

function SkillIcon({ skill }: { readonly skill: SharedSkill }): ReactElement {
  return skill.builtIn ? (
    <IconTile icon={Sparkles} tone="violet" />
  ) : (
    <IconTile icon={BookOpen} tone="blue" />
  );
}

/** Where the user's skills and the shared instructions live, and who sees them. */
function SkillsFolderNote(): ReactElement {
  return (
    <>
      Your skills live in <code>&lt;data dir&gt;/shared/skills</code> (
      <code>/data/shared/skills</code> in Docker), which Wirebot uses with every provider. Its
      instructions are in <code>&lt;data dir&gt;/shared/AGENTS.md</code>.
    </>
  );
}

function filterSkills(skills: readonly SharedSkill[], query: string): readonly SharedSkill[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return skills;
  return skills.filter(
    (skill) =>
      skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle),
  );
}

/** The listings of the directories that were opened, by path. One opened again stays in sight while it is asked for. */
type Directories = ReadonlyMap<string, AsyncState<SkillDirectory>>;

/** The directories of one skill, the same while the caller lives; the top one is open from the start. */
function useDirectories(skill: string): {
  readonly directories: Directories;
  readonly open: (path: string) => void;
} {
  const [directories, setDirectories] = useState<Directories>(new Map());
  const open = (path: string): void => {
    const keep = (listing: AsyncState<SkillDirectory>): void =>
      setDirectories((current) => new Map(current).set(path, listing));
    void call("skillResource", { skill, path })
      .then((resource) => {
        if (resource.type !== "directory") throw new Error("This path is not a directory.");
        keep({ value: resource });
      })
      .catch((error: unknown) => keep({ error }));
  };
  useEffect(() => open(""), []);
  return { directories, open };
}

function useSkillFile(skill: string, path: string | undefined): AsyncState<SkillFile> {
  return useAsync(
    path === undefined
      ? undefined
      : async (): Promise<SkillFile> => {
          const resource = await call("skillResource", { skill, path });
          if (resource.type !== "file") throw new Error("This path is not a file.");
          return resource;
        },
    [skill, path],
  );
}

function SkillDetailMobile({ skill }: { readonly skill: SharedSkill }): ReactElement {
  const [tab, setTab] = useState<"instructions" | "files">("instructions");
  const [directoryPath, setDirectoryPath] = useState("");
  const [previewPath, setPreviewPath] = useState<string>();
  const document = useSkillFile(skill.name, "SKILL.md");
  const { directories, open } = useDirectories(skill.name);
  const preview = useSkillFile(skill.name, previewPath);
  const count = directories.get("")?.value?.entries.length;
  const openDirectory = (path: string): void => {
    setDirectoryPath(path);
    open(path);
  };
  const crumbParts = directoryPath.split("/").filter((part) => part.length > 0);
  return (
    <>
      <Page
        title={skill.name}
        subtitle={skill.builtIn ? "Built into Wirebot" : "Yours"}
        back={skillsPage}
        onBack={
          directoryPath === "" ? undefined : () => openDirectory(parentDirectory(directoryPath))
        }
        intro={
          <div className="skillIntro">
            <p className="skillIntro-description">{skill.description}</p>
            <Segmented
              aria-label="Skill content"
              options={[
                { value: "instructions", label: "Instructions" },
                { value: "files", label: count === undefined ? "Files" : `Files · ${count}` },
              ]}
              value={tab}
              onChange={setTab}
            />
          </div>
        }
      >
        {tab === "instructions" ? (
          <>
            <div className="card card-prose">
              <Instructions document={document} />
            </div>
            <Hint>These are the instructions Wirebot reads when it uses the skill.</Hint>
          </>
        ) : (
          <>
            <section className="section">
              {crumbParts.length === 0 ? undefined : (
                <div className="crumbsSmall">
                  <button type="button" className="linkButton" onClick={() => openDirectory("")}>
                    {skill.name}
                  </button>
                  {crumbParts.map((part, index) => {
                    const path = crumbParts.slice(0, index + 1).join("/");
                    const last = index === crumbParts.length - 1;
                    return (
                      <span key={path} className="crumbsSmall-part">
                        <ChevronRight aria-hidden="true" />
                        {last ? (
                          <span className="crumbsSmall-current">{part}</span>
                        ) : (
                          <button
                            type="button"
                            className="linkButton"
                            onClick={() => openDirectory(path)}
                          >
                            {part}
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}
              <DirectoryList
                listing={directories.get(directoryPath)}
                onDirectory={openDirectory}
                onFile={setPreviewPath}
              />
            </section>
            <Hint>
              Tap a file to preview it. Text and images open in a sheet; other files show their size
              and type.
            </Hint>
          </>
        )}
      </Page>
      {previewPath === undefined ? undefined : (
        <Sheet
          title={previewPath.split("/").at(-1) ?? previewPath}
          description={preview.value === undefined ? previewPath : sizeAndType(preview.value)}
          className="sheet-preview"
          onClose={() => setPreviewPath(undefined)}
        >
          <FilePreview file={preview} />
        </Sheet>
      )}
    </>
  );
}

function DirectoryList({
  listing,
  onDirectory,
  onFile,
}: {
  readonly listing: AsyncState<SkillDirectory> | undefined;
  readonly onDirectory: (path: string) => void;
  readonly onFile: (path: string) => void;
}): ReactElement {
  return (
    <Loaded state={listing} failed="Couldn’t open this folder">
      {({ entries }) =>
        entries.length === 0 ? (
          <Hint>This folder is empty.</Hint>
        ) : (
          <Group>
            {entries.map((entry) => (
              <RowButton
                key={entry.path}
                before={<EntryIcon entry={entry} />}
                label={entry.name}
                value={
                  entry.type === "file" && entry.size !== null ? formatBytes(entry.size) : undefined
                }
                chevron
                onClick={() =>
                  entry.type === "directory" ? onDirectory(entry.path) : onFile(entry.path)
                }
              />
            ))}
          </Group>
        )
      }
    </Loaded>
  );
}

function iconOf({ type, name }: SkillDirectoryEntry): LucideIcon {
  if (type === "directory") return Folder;
  return name.toLowerCase().endsWith(".md") ? FileText : File;
}

function EntryIcon({ entry }: { readonly entry: SkillDirectoryEntry }): ReactElement {
  const icon = iconOf(entry);
  return (
    <IconTile icon={icon} tone={icon === Folder ? "amber" : icon === FileText ? "blue" : "gray"} />
  );
}

function SkillDetailDesktop({ skill }: { readonly skill: SharedSkill }): ReactElement {
  const [selectedPath, setSelectedPath] = useState<string>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const document = useSkillFile(skill.name, "SKILL.md");
  const { directories, open } = useDirectories(skill.name);
  const file = useSkillFile(skill.name, selectedPath);
  const count = directories.get("")?.value?.entries.length;
  const toggle = (path: string): void => {
    const next = new Set(expanded);
    if (!next.delete(path)) {
      next.add(path);
      open(path);
    }
    setExpanded(next);
  };
  const choose = (path: string): void => setSelectedPath(path === "SKILL.md" ? undefined : path);
  return (
    <>
      <ContentHeader
        crumbs={[
          "Skills",
          <span key="name" className="mono">
            {skill.name}
          </span>,
        ]}
      >
        <span className="contentHeader-status">
          {[
            skill.builtIn ? "Built-in" : "Yours",
            count === undefined ? undefined : fileCount(count),
          ]
            .filter((part) => part !== undefined)
            .join(" · ")}
        </span>
      </ContentHeader>
      <div className="skillDesk">
        <main className="skillDesk-main">
          <div className="skillDesk-column">
            {selectedPath === undefined ? (
              <>
                <p className="skillDesk-description">{skill.description}</p>
                <Instructions document={document} />
              </>
            ) : (
              <>
                <div className="skillDesk-fileHead">
                  <span className="mono">{selectedPath}</span>
                  {file.value === undefined ? undefined : <span>{sizeAndType(file.value)}</span>}
                </div>
                <FilePreview file={file} />
              </>
            )}
          </div>
        </main>
        <aside className="tree" aria-label="Skill files">
          <div className="tree-label">Files</div>
          <TreeLevel
            path=""
            depth={0}
            directories={directories}
            expanded={expanded}
            selectedPath={selectedPath ?? "SKILL.md"}
            onToggle={toggle}
            onChoose={choose}
          />
        </aside>
      </div>
    </>
  );
}

interface TreeLevelProps {
  /** The directory whose entries these are. */
  readonly path: string;
  readonly depth: number;
  readonly directories: Directories;
  readonly expanded: ReadonlySet<string>;
  readonly selectedPath: string;
  readonly onToggle: (path: string) => void;
  readonly onChoose: (path: string) => void;
}

function TreeLevel(props: TreeLevelProps): ReactElement {
  const { depth } = props;
  const listing = props.directories.get(props.path);
  const entries = listing?.value?.entries ?? [];
  const indent = { paddingLeft: `${6 + depth * 14}px` };
  if (entries.length === 0) {
    return (
      <div className="tree-note" style={depth === 0 ? undefined : indent}>
        {listing === undefined ? (
          <Spinner />
        ) : listing.error !== undefined ? (
          messageOf(listing.error)
        ) : depth === 0 ? (
          "This skill has no bundled files."
        ) : (
          "Empty folder"
        )}
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const isDirectory = entry.type === "directory";
        const isOpen = isDirectory && props.expanded.has(entry.path);
        const Icon = iconOf(entry);
        return (
          <div key={entry.path}>
            <button
              type="button"
              className={cn("tree-row", props.selectedPath === entry.path && "tree-selected")}
              style={indent}
              aria-expanded={isDirectory ? isOpen : undefined}
              aria-current={props.selectedPath === entry.path ? "true" : undefined}
              onClick={() =>
                isDirectory ? props.onToggle(entry.path) : props.onChoose(entry.path)
              }
            >
              <span className="tree-glyph" aria-hidden="true">
                {isDirectory ? (
                  <ChevronRight className={cn("tree-chevron", isOpen && "tree-chevronOpen")} />
                ) : undefined}
              </span>
              <Icon
                className={cn("tree-icon", isDirectory && "tree-iconFolder")}
                aria-hidden="true"
              />
              <span className="tree-name">{entry.name}</span>
              {entry.type === "file" && entry.size !== null ? (
                <span className="tree-size">{formatBytes(entry.size)}</span>
              ) : undefined}
            </button>
            {isOpen ? <TreeLevel {...props} path={entry.path} depth={depth + 1} /> : undefined}
          </div>
        );
      })}
    </>
  );
}

interface LoadedProps<Value> {
  readonly state: AsyncState<Value> | undefined;
  /** What to say when it did not come. */
  readonly failed: string;
  readonly children: (value: Value) => ReactNode;
}

/** What a page waits for, once it is here. */
function Loaded<Value>({ state, failed, children }: LoadedProps<Value>): ReactNode {
  if (state?.error !== undefined) {
    return <Banner header={failed} subheader={messageOf(state.error)} />;
  }
  if (state?.value !== undefined) return children(state.value);
  return (
    <div className="resourceLoading">
      <Spinner />
    </div>
  );
}

function Instructions({ document }: { readonly document: AsyncState<SkillFile> }): ReactElement {
  const failed = "Couldn’t read SKILL.md";
  return (
    <Loaded state={document} failed={failed}>
      {({ encoding, content }) =>
        encoding === "utf8" ? (
          renderMarkdown(content, true)
        ) : (
          <Banner header={failed} subheader="SKILL.md is not a readable text file." />
        )
      }
    </Loaded>
  );
}

function FilePreview({ file }: { readonly file: AsyncState<SkillFile> }): ReactElement {
  return (
    <Loaded state={file} failed="Couldn’t preview this file">
      {({ path, mediaType, encoding, content }) => {
        if (encoding === "utf8") {
          return mediaType === "text/markdown" || path.toLowerCase().endsWith(".md") ? (
            renderMarkdown(content)
          ) : (
            <pre className="source">{content}</pre>
          );
        }
        if (mediaType.startsWith("image/")) {
          return (
            <div className="imagePreview">
              <img src={`data:${mediaType};base64,${content}`} alt={path} />
            </div>
          );
        }
        return <Hint>This binary file can be browsed, but it cannot be previewed here.</Hint>;
      }}
    </Loaded>
  );
}

function renderMarkdown(content: string, stripFrontmatter = false): ReactElement {
  const markdown = stripFrontmatter
    ? content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    : content;
  return (
    <div className="prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
    </div>
  );
}

function parentDirectory(path: string): string {
  return path.split("/").slice(0, -1).join("/");
}

function fileCount(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

function sizeAndType({ size, mediaType }: SkillFile): string {
  return `${formatBytes(size)} · ${mediaType}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / 1_024 / 1_024).toFixed(1)} MB`;
}
