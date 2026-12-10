#ifndef DSH_JOB_STDIO_H
#define DSH_JOB_STDIO_H
#include <sys/types.h>
struct fd;
struct dsh_job_stdio {
  struct fd *guest[3];
  int host[3];
  struct fd *master; // guest PTY, never a host fd or inherited by the child
};
// Owns three dedicated pipes; caller transfers each guest slot to its fdtable.
// No host standard descriptors are borrowed. Positive host errno on failure.
int dsh_job_stdio_new(struct dsh_job_stdio *, unsigned uid, unsigned gid);
// PTY setup runs on the unpublished guest session leader. Returns guest errno.
int dsh_job_pty_new(struct dsh_job_stdio *, unsigned cols, unsigned rows);
// Input and resize never wait for terminal buffer capacity. Output readiness
// is waited for only by the dedicated reader, without owner/bridge locks.
int dsh_job_pty_write(struct fd *, const void *, size_t, size_t *written);
int dsh_job_pty_resize(struct fd *, unsigned cols, unsigned rows);
ssize_t dsh_job_pty_read(struct fd *, void *, size_t); // POSIX read convention
void dsh_job_stdio_close(struct dsh_job_stdio *);
#endif
