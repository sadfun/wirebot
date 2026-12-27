/*
 * The fence between the agents and Wirebot, inside one ordinary container. It keeps two things from
 * an agent, which has root here: Wirebot's own files, in /wirebot, which it may read and run but not
 * change, and the messengers' tokens. Permissions keep nothing from root. Landlock does: a process
 * that puts a ruleset on itself loses for good what the ruleset leaves out, and so does all it
 * starts; and it can no longer look into a process outside, where alone the tokens are, in the
 * environment and the memory of Wirebot and of the container's first process.
 *
 *   fence init <arguments>   the container's first process: puts the fence up, prepares /data
 *                            and runs Wirebot with the arguments
 *   fence run <command>      runs a command behind the fence as the agents' user, from outside
 *                            it: Wirebot starts every program so, and so does a person who
 *                            enters the container
 *   sudo <arguments>         under this name, runs the real sudo behind the fence as root, which
 *                            nothing behind the fence can become by itself
 *
 * This program is static, and Wirebot has a loader and libraries of its own: what an agent changes
 * in the system must not run outside the fence, the next start of the container included. For the
 * same reason /data is prepared behind the fence. A program of the system that `docker exec`
 * starts does run outside it, with the container's environment.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/landlock.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define FENCE "/wirebot/bin/fence"
#define REAL_SUDO "/usr/bin/sudo.real"
#define AGENT_UID 1000
/* Behind the fence nothing can remove it: it is in /wirebot. */
#define SOCKET "/wirebot/run/fence.sock"
/* Version 1 (Linux 5.13 to 5.18) refuses every rename from one folder to another, `git mv` too. */
#define OLDEST_LANDLOCK 2
#define END_MS 5000
/* The server's socket, which the first process hands it. */
#define LISTENER 3

/* What no agent is given; the names are also in bridgeOnlyEnvironmentKeys of src/config/env.ts. */
static const char *const secrets[] = {
    "TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN",      "SLACK_APP_TOKEN",
    "DISCORD_BOT_TOKEN",  "CODEX_CHATGPT_TOKEN", NULL,
};

/*
 * Where Bun looks for certificate authorities besides those it has built in: an agent may add its
 * own to the system's. Wirebot is given a place where there are none, and the agents the system's.
 */
static const char *const certificates[] = {"SSL_CERT_FILE", "SSL_CERT_DIR", NULL};
#define NONE "/wirebot/none"

static _Noreturn void die(const char *what) {
  fprintf(stderr, "fence: %s: %s\n", what, strerror(errno));
  exit(125);
}

/* ── The ruleset ──────────────────────────────────────────────────────────── */

#define ON_A_FILE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define IN_A_FOLDER                                                                       \
  (LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |                       \
   LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | \
   LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |                          \
   LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER)

/* The version of Landlock here; below 1 there is none, as where Docker's seccomp profile stops it. */
static int landlock(void) {
  return syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

/*
 * Fence this process: it may change anything on the machine but /wirebot; to read and to run is as
 * free as ever. A rule only gives, and gives for all that is beneath, so each entry of the root but
 * that one gets a rule; what is put directly into the root later has none.
 */
static void put_fence(void) {
  int version = landlock();
  uint64_t changes = ON_A_FILE | IN_A_FOLDER;
  if (version < 3) changes &= ~(uint64_t)LANDLOCK_ACCESS_FS_TRUNCATE;
  struct landlock_ruleset_attr attr = {.handled_access_fs = changes};
  /* A signal reaches only what is behind the fence too: `pkill wirebot` ends the agents alone. */
  if (version >= 6) attr.scoped = LANDLOCK_SCOPE_SIGNAL;
  size_t size = version >= 6 ? sizeof attr : sizeof attr.handled_access_fs;
  int ruleset = syscall(SYS_landlock_create_ruleset, &attr, size, 0);
  if (ruleset < 0) die("landlock_create_ruleset");

  DIR *root = opendir("/");
  if (root == NULL) die("/");
  for (struct dirent *entry; (entry = readdir(root)) != NULL;) {
    if (strcmp(entry->d_name, "..") == 0 || strcmp(entry->d_name, ".") == 0) continue;
    if (strcmp(entry->d_name, "wirebot") == 0) continue;
    /* A link has no rule: the one for what it leads to is the one that counts. */
    int file = openat(dirfd(root), entry->d_name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    struct stat found;
    if (file < 0 || fstat(file, &found)) die(entry->d_name);
    struct landlock_path_beneath_attr rule = {
        .allowed_access = S_ISDIR(found.st_mode) ? changes : changes & ON_A_FILE,
        .parent_fd = file,
    };
    if (!S_ISLNK(found.st_mode) &&
        syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) {
      die(entry->d_name);
    }
    close(file);
  }
  closedir(root);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("no_new_privs");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0)) die("landlock_restrict_self");
  close(ruleset);
}

/* ── A request to run a command behind the fence ──────────────────────────── */

/*
 * What a request begins with, together with four files: the three standard ones and the working
 * folder. The arguments and then the environment follow, each ending in a NUL. From then on each
 * byte to the server is a signal for the command, and the one byte back is its exit status.
 */
struct request {
  uint32_t size;
  uint32_t arguments;
  uint32_t umask;
  uint32_t as_root;
};
#define FILES 4

static void allow_signals(void) {
  sigset_t none;
  sigemptyset(&none);
  sigprocmask(SIG_SETMASK, &none, NULL);
}

static int exit_status(int status) {
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int64_t now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000LL + now.tv_nsec / 1000000;
}

static int server_socket(int (*attach)(int, const struct sockaddr *, socklen_t)) {
  struct sockaddr_un address = {.sun_family = AF_UNIX, .sun_path = SOCKET};
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) die("socket");
  if (attach(fd, (struct sockaddr *)&address, sizeof address) == 0) return fd;
  close(fd);
  return -1;
}

static void become_agent(void) {
  struct passwd *agent = getpwuid(AGENT_UID);
  if (agent == NULL) die("the agents' user");
  if (initgroups(agent->pw_name, agent->pw_gid) || setgid(agent->pw_gid) || setuid(AGENT_UID)) {
    die("the agents' user");
  }
}

static void run_requested(const struct request *request, const int *files, char **arguments,
                          char **environment) {
  allow_signals();
  umask(request->umask);
  /* A terminal its owner has let go of (see `ask`) becomes the command's; any other stays as it is. */
  setsid();
  ioctl(files[0], TIOCSCTTY, 0);
  if (!request->as_root) become_agent();
  if (fchdir(files[3]) && chdir("/")) die("the working folder");
  for (int fd = 0; fd < 3; fd++) dup2(files[fd], fd);
  environ = environment;
  execvp(arguments[0], arguments);
  fprintf(stderr, "%s: %s\n", arguments[0], strerror(errno));
  _exit(127);
}

/*
 * Follow a command to its end, in a process of the server's own. What an agent's command leaves
 * running in its process group ends with it, and all of it at once when the one who asked is gone:
 * Wirebot ends an agent so. What `sudo` started may go on, as it does without the fence.
 */
static void follow(int client, int children, pid_t command, int as_root) {
  int status = 0, running = 1, stopping = 0;
  int64_t kill_at = 0;
  for (;;) {
    struct pollfd ready[] = {{.fd = client, .events = POLLIN}, {.fd = children, .events = POLLIN}};
    poll(ready, 2, running ? -1 : 50);
    if (ready[1].revents) {
      struct signalfd_siginfo ended;
      if (read(children, &ended, sizeof ended) < 0) die("signalfd");
    }
    if (ready[0].revents) {
      unsigned char number;
      if (read(client, &number, 1) != 1) {
        kill(-command, as_root ? SIGTERM : SIGKILL);
        _exit(0);
      }
      if (number == SIGHUP || number == SIGTERM) stopping = 1;
      kill(running && number != SIGTERM ? command : -command, number);
    }
    if (running && waitpid(command, &status, WNOHANG) == command) {
      if (as_root) break;
      running = 0;
      kill_at = now_ms() + END_MS;
      if (!stopping) kill(-command, SIGTERM);
    }
    if (!running) {
      if (kill(-command, 0)) break;
      if (now_ms() > kill_at) kill(-command, SIGKILL);
      if (now_ms() > kill_at + END_MS) break;
    }
  }
  unsigned char code = exit_status(status);
  _exit(write(client, &code, 1) == 1 ? 0 : 1);
}

static void answer(int client) {
  struct ucred asking;
  socklen_t size = sizeof asking;
  if (getsockopt(client, SOL_SOCKET, SO_PEERCRED, &asking, &size)) die("the one who asks");
  if (asking.uid != 0 && asking.uid != AGENT_UID) _exit(1);

  struct request request;
  int files[FILES];
  char control[CMSG_SPACE(sizeof files)];
  struct iovec head = {&request, sizeof request};
  struct msghdr message = {
      .msg_iov = &head, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
  if (recvmsg(client, &message, MSG_CMSG_CLOEXEC | MSG_WAITALL) != sizeof request) _exit(1);
  struct cmsghdr *passed = CMSG_FIRSTHDR(&message);
  if (passed == NULL || passed->cmsg_len != CMSG_LEN(sizeof files)) _exit(1);
  memcpy(files, CMSG_DATA(passed), sizeof files);

  char *text = malloc((size_t)request.size + 1);
  char **words = calloc((size_t)request.size + 2, sizeof *words);
  if (text == NULL || words == NULL) die("a request");
  for (size_t got = 0; got < request.size;) {
    ssize_t part = read(client, text + got, request.size - got);
    if (part <= 0) _exit(1);
    got += part;
  }
  text[request.size] = '\0';
  /* The arguments, a NULL, the environment, and the NULL that calloc left. */
  char **environment = words + request.arguments + 1;
  char **next = words;
  for (char *word = text; word < text + request.size; word += strlen(word) + 1) {
    if (next == environment - 1) next++;
    *next++ = word;
  }
  if (request.arguments == 0 || next < environment - 1) _exit(1);

  sigset_t child;
  sigemptyset(&child);
  sigaddset(&child, SIGCHLD);
  if (sigprocmask(SIG_BLOCK, &child, NULL)) die("sigprocmask");
  signal(SIGCHLD, SIG_DFL);
  int children = signalfd(-1, &child, SFD_CLOEXEC);
  if (children < 0) die("signalfd");
  pid_t command = fork();
  if (command < 0) die("fork");
  if (command == 0) run_requested(&request, files, words, environment);
  /* A pipe ends when the command lets go of it. */
  for (int i = 0; i < FILES; i++) close(files[i]);
  free(text);
  free(words);
  follow(client, children, command, request.as_root);
}

/* Fence this process, and run from here what is asked for: all of it is behind the fence with it. */
static void serve(void) {
  signal(SIGCHLD, SIG_IGN);
  if (fcntl(LISTENER, F_SETFD, FD_CLOEXEC)) die("the server's socket");
  put_fence();
  for (;;) {
    int client = accept4(LISTENER, NULL, NULL, SOCK_CLOEXEC);
    if (client < 0) die("accept");
    if (fork() == 0) {
      close(LISTENER);
      answer(client);
    }
    close(client);
  }
}

static int asked;
static void pass_on(int number) {
  unsigned char byte = number;
  if (write(asked, &byte, 1) != 1) return;
}

/*
 * Have the server run a command with this process's files, folder and environment, pass it the
 * signals that come here, and return its exit status; -1 where there is no server.
 */
static int ask(char *const *arguments, int as_root) {
  asked = server_socket(connect);
  if (asked < 0) return -1;

  struct request request = {.umask = umask(0), .as_root = as_root};
  umask(request.umask);
  size_t size = 0;
  for (char *const *word = arguments; *word != NULL; word++) {
    size += strlen(*word) + 1;
    request.arguments++;
  }
  for (char **word = environ; *word != NULL; word++) size += strlen(*word) + 1;
  request.size = size;
  char *text = malloc(size), *end = text;
  if (text == NULL) die("a request");
  for (char *const *word = arguments; *word != NULL; word++) end = stpcpy(end, *word) + 1;
  for (char **word = environ; *word != NULL; word++) end = stpcpy(end, *word) + 1;

  int files[FILES] = {0, 1, 2, open(".", O_PATH | O_CLOEXEC)};
  if (files[3] < 0) files[3] = open("/", O_PATH | O_CLOEXEC);
  char control[CMSG_SPACE(sizeof files)] = {0};
  struct iovec head = {&request, sizeof request};
  struct msghdr message = {
      .msg_iov = &head, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
  struct cmsghdr *passed = CMSG_FIRSTHDR(&message);
  passed->cmsg_level = SOL_SOCKET;
  passed->cmsg_type = SCM_RIGHTS;
  passed->cmsg_len = CMSG_LEN(sizeof files);
  memcpy(CMSG_DATA(passed), files, sizeof files);

  signal(SIGPIPE, SIG_IGN);
  /* A terminal opened for this process alone, as `docker exec -it` does, goes to the command. */
  if (getsid(0) == getpid()) {
    signal(SIGHUP, SIG_IGN);
    ioctl(0, TIOCNOTTY);
    signal(SIGHUP, SIG_DFL);
  }
  if (sendmsg(asked, &message, 0) != sizeof request) die("a request");
  for (size_t sent = 0; sent < size;) {
    ssize_t part = write(asked, text + sent, size - sent);
    if (part < 0) die("a request");
    sent += part;
  }
  static const int passed_on[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2, SIGWINCH, 0};
  for (const int *number = passed_on; *number != 0; number++) {
    /* One this process was told to ignore, as by nohup, the command is not sent either. */
    if (signal(*number, pass_on) == SIG_IGN) signal(*number, SIG_IGN);
  }
  for (int fd = 0; fd < 3; fd++) close(fd);

  unsigned char code;
  ssize_t got;
  while ((got = read(asked, &code, 1)) < 0 && errno == EINTR) continue;
  return got == 1 ? code : 137;
}

static int run(char **command) {
  for (const char *const *name = secrets; *name != NULL; name++) unsetenv(*name);
  for (const char *const *name = certificates; *name != NULL; name++) {
    const char *value = getenv(*name);
    if (value != NULL && strcmp(value, NONE) == 0) unsetenv(*name);
  }
  int code = ask(command, 0);
  if (code >= 0) return code;
  /* Where Landlock works, an agent never runs without it. */
  if (landlock() >= OLDEST_LANDLOCK) die("the fence is not up");
  if (geteuid() == 0) become_agent();
  execvp(command[0], command);
  die(command[0]);
}

static int sudo(const char *name, char **arguments, int count) {
  char **command = calloc(count + 5, sizeof *command);
  if (command == NULL) die("sudo");
  int used = 0, edits = strcmp(name, "sudoedit") == 0;
  command[used++] = REAL_SUDO;
  if (edits) command[used++] = "-e";
  for (int i = 0; i < count; i++) {
    edits |= strcmp(arguments[i], "-e") == 0 || strcmp(arguments[i], "--edit") == 0;
  }
  /* The real one is run by root and would name it; scripts give files back to who is named here. */
  struct passwd *agent = getpwuid(AGENT_UID);
  if (!edits && agent != NULL && getuid() == AGENT_UID) {
    if (asprintf(&command[used++], "SUDO_USER=%s", agent->pw_name) < 0 ||
        asprintf(&command[used++], "SUDO_UID=%d", getuid()) < 0 ||
        asprintf(&command[used++], "SUDO_GID=%d", getgid()) < 0) {
      die("sudo");
    }
  }
  memcpy(command + used, arguments, count * sizeof *command);
  int code = ask(command, 1);
  if (code >= 0) return code;
  execv(REAL_SUDO, command);
  die(REAL_SUDO);
}

/* ── The container's first process ────────────────────────────────────────── */

/* The server starts from an empty environment: what it runs can read its memory. */
static pid_t start_server(int listener) {
  pid_t server = fork();
  if (server < 0) die("fork server");
  if (server != 0) return server;
  allow_signals();
  if (fcntl(listener, F_SETFD, 0) || dup2(listener, LISTENER) < 0) die("the fence");
  execve(FENCE, (char *[]){"fence", "serve", NULL}, (char *[]){NULL});
  die(FENCE);
}

static void prepare_data(pid_t server) {
  char *command[] = {"/wirebot/bin/prepare.sh", NULL};
  pid_t child = fork();
  if (child == 0) {
    allow_signals();
    for (const char *const *name = secrets; *name != NULL; name++) unsetenv(*name);
    if (server) _exit(ask(command, 1));
    execv(command[0], command);
    die(command[0]);
  }
  int status;
  if (child < 0) die("preparing /data");
  for (;;) {
    pid_t ended = waitpid(-1, &status, 0);
    if (ended < 0) die("preparing /data");
    if (ended == child) break;
    if (ended == server) {
      fprintf(stderr, "fence: server ended preparing /data (%d)\n", exit_status(status));
      exit(1);
    }
  }
  if (exit_status(status) != 0) {
    fprintf(stderr, "fence: preparing /data failed (%d)\n", exit_status(status));
    exit(1);
  }
}

static pid_t start_wirebot(char **arguments, int count, int fenced) {
  pid_t wirebot = fork();
  if (wirebot < 0) die("fork Wirebot");
  if (wirebot != 0) return wirebot;
  allow_signals();
  /* A Ctrl-C reaches Wirebot from the first process alone. */
  setpgid(0, 0);
  if (chdir("/wirebot")) die("/wirebot");
  if (geteuid() == 0) become_agent();
  unsetenv("WIREBOT_FENCE");
  if (fenced) {
    /* The same rule for Wirebot: a link an agent left in /data must not have it write to /wirebot. */
    put_fence();
    setenv("WIREBOT_FENCE", FENCE, 1);
    for (const char *const *name = certificates; *name != NULL; name++) setenv(*name, NONE, 0);
  }
  char **command = calloc(count + 5, sizeof *command);
  if (command == NULL) die("Wirebot");
  memcpy(command, (char *[]){"/wirebot/lib/ld.so", "--library-path", "/wirebot/lib",
                             "/wirebot/bin/wirebot"}, 4 * sizeof *command);
  memcpy(command + 4, arguments, count * sizeof *command);
  execv(command[0], command);
  die(command[0]);
}

static int init(char **arguments, int count) {
  sigset_t all;
  sigfillset(&all);
  sigprocmask(SIG_SETMASK, &all, NULL);

  int fenced = geteuid() == 0 && landlock() >= OLDEST_LANDLOCK;
  int listener = -1;
  pid_t server = 0;
  if (fenced) {
    unlink(SOCKET);
    listener = server_socket(bind);
    if (listener < 0 || chown(SOCKET, AGENT_UID, 0) || listen(listener, 64)) die(SOCKET);
    server = start_server(listener);
  } else {
    fprintf(stderr,
            "fence: there is no fence around the agents, who can reach the messengers' tokens: it "
            "needs %s.\n",
            geteuid() == 0 ? "Landlock (Linux 5.19 and Docker 23, or newer)"
                           : "a container that starts as root");
  }
  prepare_data(server);
  pid_t wirebot = start_wirebot(arguments, count, fenced);

  for (;;) {
    siginfo_t received;
    if (sigwaitinfo(&all, &received) < 0) continue;
    if (received.si_signo != SIGCHLD) {
      kill(wirebot, received.si_signo);
      continue;
    }
    pid_t ended;
    for (int status; (ended = waitpid(-1, &status, WNOHANG)) > 0;) {
      if (ended == wirebot) return exit_status(status);
      if (ended == server) {
        /* An agent has root behind the fence, and may have killed it. */
        fprintf(stderr, "fence: the fence's server ended (%d); starting it again\n",
                exit_status(status));
        sleep(1);
        server = start_server(listener);
      }
    }
  }
}

int main(int count, char **arguments) {
  /* Closes /proc/<pid>/environ and the memory, where the tokens may be, to all but this process. */
  prctl(PR_SET_DUMPABLE, 0);
  for (int fd = 0; fd < 3; fd++) {
    if (fcntl(fd, F_GETFD) < 0 && open("/dev/null", O_RDWR) != fd) return 125;
  }
  const char *slash = strrchr(arguments[0], '/');
  const char *name = slash == NULL ? arguments[0] : slash + 1;
  if (strcmp(name, "fence") != 0) return sudo(name, arguments + 1, count - 1);
  const char *what = count > 1 ? arguments[1] : "";
  if (strcmp(what, "init") == 0) return init(arguments + 2, count - 2);
  if (strcmp(what, "serve") == 0) serve();
  if (strcmp(what, "run") == 0 && count > 2) return run(arguments + 2);
  fprintf(stderr, "Usage: fence run <command> [arguments]\n");
  return 2;
}
