#include "job_stdio.h"
#include "pipe_sigpipe.h"
#include "fs/fd.h"
#include "fs/real.h"
#include "fs/tty.h"
#include "fs/devices.h"
#include "kernel/task.h"
#include "kernel/errno.h"
#include <errno.h>
#include <stdio.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdlib.h>
extern ssize_t dsh_pipe_read(struct fd *, void *, size_t);
extern ssize_t dsh_pipe_write(struct fd *, const void *, size_t);
extern int dsh_pipe_getflags(struct fd *);
extern int dsh_pipe_setflags(struct fd *, dword_t);
static const struct fd_ops pipe_ops = {
    .read = dsh_pipe_read,
    .write = dsh_pipe_write,
    .close = realfs_close,
    .poll = realfs_poll,
    .getflags = dsh_pipe_getflags,
    .setflags = dsh_pipe_setflags,
};
void dsh_job_stdio_close(struct dsh_job_stdio *s) {
  for (int i = 0; i < 3; i++) {
    if (s->guest[i]) {
      fd_close(s->guest[i]);
      s->guest[i] = NULL;
    }
    if (s->host[i] >= 0) {
      close(s->host[i]);
      s->host[i] = -1;
    }
  }
  if (s->master) { fd_close(s->master); s->master = NULL; }
}
int dsh_job_pty_new(struct dsh_job_stdio *s, unsigned cols, unsigned rows) {
  struct fd *master = generic_open("/dev/ptmx", O_RDWR_ | O_NOCTTY_ | O_NONBLOCK_ | O_NOFOLLOW_, 0);
  if (IS_ERR(master)) return PTR_ERR(master);
  s->master = master;
  if (master->ops != &tty_dev.fd || master->tty->type != TTY_PSEUDO_MASTER_MAJOR)
    return _ENOTTY;
  dword_t number, unlocked = 0;
  int err = master->ops->ioctl(master, TIOCGPTN_, &number);
  if (!err) err = master->ops->ioctl(master, TIOCSPTLCK_, &unlocked);
  if (err) return err;
  char path[32];
  snprintf(path, sizeof path, "/dev/pts/%u", (unsigned)number);
  struct fd *slave = generic_open(path, O_RDWR_ | O_NOCTTY_, 0);
  if (IS_ERR(slave)) return PTR_ERR(slave);
  s->guest[0] = slave;
  if (slave->ops != &tty_dev.fd || slave->tty != master->tty->pty.other) return _ENOTTY;
  // become_new_init_child made current a session leader. Size the slave BEFORE
  // attaching it: SIGWINCH must not target a task whose pthread doesn't exist.
  struct winsize_ ws = {.col = cols, .row = rows};
  err = slave->ops->ioctl(slave, TIOCSWINSZ_, &ws);
  if (!err) err = slave->ops->ioctl(slave, TIOCSCTTY_, NULL);
  if (err) return err;
  s->guest[1] = fd_retain(slave);
  s->guest[2] = fd_retain(slave);
  return 0;
}

// The master retains its slave. Never nest their locks: the slave line
// discipline can echo back into the master while holding the slave lock.
static bool pty_hung_up(struct fd *master) {
  lock(&master->tty->lock);
  bool hup = master->tty->hung_up;
  unlock(&master->tty->lock);
  return hup;
}
int dsh_job_pty_write(struct fd *master, const void *bytes, size_t len, size_t *written) {
  if (pty_hung_up(master)) return EPIPE;
  // Pinned tty_write returns the requested size even on a partial driver
  // write. The raw master's driver is tty_input(slave); use its actual count.
  if (len > TTY_BUF_SIZE) len = TTY_BUF_SIZE;
  ssize_t n = tty_input(master->tty->pty.other, bytes, len, false);
  if (n < 0) return n == _EAGAIN ? EAGAIN : n == _EINTR ? EINTR : EIO;
  *written = (size_t)n;
  return 0;
}
int dsh_job_pty_resize(struct fd *master, unsigned cols, unsigned rows) {
  if (pty_hung_up(master)) return EPIPE;
  struct winsize_ ws = {.col = cols, .row = rows};
  // The confined ioctl serializes resize/foreground validation with exit and
  // sends only to that tty's session and generation, under pids_lock.
  int e = master->ops->ioctl(master, TIOCSWINSZ_, &ws);
  return !e ? 0 : e == _ESRCH ? ESRCH : e == _EPERM ? EPERM : EIO;
}

// In the confined tty.c patch. Nonblocking: queued bytes first, then HUP/EOF.
extern ssize_t dsh_pty_read_ready(struct fd *, void *, size_t);
ssize_t dsh_job_pty_read(struct fd *master, void *buf, size_t len) {
  struct tty *tty = master->tty;
  for (;;) {
    ssize_t n = dsh_pty_read_ready(master, buf, len);
    if (n != _EAGAIN) return n;
    // Fresh tracked reader pthread: current is NULL. Do NOT borrow a running
    // task's TLS (wait_for would mutate its waiting_cond). No owner locks held.
    lock(&tty->lock);
    int e = 0;
    if (!tty->bufsize && !tty->hung_up)
      e = wait_for_ignore_signals(&tty->produced, &tty->lock, NULL);
    unlock(&tty->lock);
    if (e) { errno = EIO; return -1; }
  }
}

int dsh_job_stdio_new(struct dsh_job_stdio *s, unsigned uid, unsigned gid) {
  s->master = NULL;
  for (int i = 0; i < 3; i++) {
    s->guest[i] = NULL;
    s->host[i] = -1;
  }
  for (int i = 0; i < 3; i++) {
    int ends[2];
    if (pipe(ends)) {
      int e = errno;
      dsh_job_stdio_close(s);
      return e;
    }
    // Set before publication; this embedding does not concurrently host exec.
    if (fcntl(ends[0], F_SETFD, FD_CLOEXEC) ||
        fcntl(ends[1], F_SETFD, FD_CLOEXEC)) {
      int e = errno;
      close(ends[0]);
      close(ends[1]);
      dsh_job_stdio_close(s);
      return e;
    }
    struct fd *f = adhoc_fd_create(&pipe_ops);
    if (!f) {
      close(ends[0]);
      close(ends[1]);
      dsh_job_stdio_close(s);
      return ENOMEM;
    }
    f->real_fd = ends[i == 0 ? 0 : 1];
    if (fcntl(f->real_fd, F_SETFL, O_NONBLOCK)) {
      int e=errno; fd_close(f); close(ends[i == 0 ? 1 : 0]);
      dsh_job_stdio_close(s); return e;
    }
    // The new stdin writer OFD is private and unpublished. Failure owns both
    // ends here; bridge construction never mutates a caller-owned OFD.
    if (i == 0 && fcntl(ends[1], F_SETFL, O_NONBLOCK)) {
      int e=errno; fd_close(f); close(ends[1]);
      dsh_job_stdio_close(s); return e;
    }
    int pipe_error = dsh_private_writer_nosigpipe(ends[1]);
    if (pipe_error) {
      fd_close(f); close(ends[i == 0 ? 1 : 0]);
      dsh_job_stdio_close(s); return pipe_error;
    }
    s->host[i] = ends[i == 0 ? 1 : 0];
    f->stat.mode = S_IFIFO | 0600;
    f->stat.uid = uid;
    f->stat.gid = gid;
    f->flags = i == 0 ? O_RDONLY_ : O_WRONLY_;
    s->guest[i] = f;
  }
  return 0;
}
