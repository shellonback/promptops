import { TestBed } from '@angular/core/testing';
import { TranslateService } from '@ngx-translate/core';
import { GitFile, GitService } from './git.service';

const file = (path: string, statusCode = 'M'): GitFile => ({ path, status: 'modified', statusCode, staged: false });

describe('GitService: repeated status checks', () => {
  let service: GitService;
  let answer: GitFile[];

  beforeEach(() => {
    answer = [file('a.ts'), file('src/b.ts')];
    (window as any).promptops = {
      getGitStatus: () => Promise.resolve({ ok: true, branch: 'main', files: answer.map((f) => ({ ...f })) }),
    };
    TestBed.configureTestingModule({ providers: [{ provide: TranslateService, useValue: { instant: (k: string) => k } }] });
    service = TestBed.inject(GitService);
  });
  afterEach(() => delete (window as any).promptops);

  it('keeps the same list when nothing changed, so what is built on it stays', async () => {
    await service.refresh('/ws');
    const [files, folders] = [service.files(), service.folders()];
    await service.refresh('/ws');
    expect(service.files()).toBe(files);
    expect(service.folders()).toBe(folders);
  });

  it('takes every real change: status, staging, new and removed files', async () => {
    await service.refresh('/ws');
    for (const next of [
      [file('a.ts', 'D'), file('src/b.ts')],
      [{ ...file('a.ts', 'D'), staged: true }, file('src/b.ts')],
      [{ ...file('a.ts', 'D'), staged: true }, file('src/b.ts'), file('c.ts', '??')],
      [file('c.ts', '??')],
      [],
    ]) {
      answer = next;
      await service.refresh('/ws');
      expect(service.files()).toEqual(next);
    }
  });

  it('is a first load only once per folder, and again after a reset', async () => {
    const first = service.refresh('/ws');
    expect(service.firstLoad()).toBeTrue();
    await first;
    expect(service.firstLoad()).toBeFalse();
    const again = service.refresh('/ws');
    expect(service.loading()).toBeTrue();
    expect(service.firstLoad()).toBeFalse();
    await again;
    const other = service.refresh('/other');
    expect(service.firstLoad()).toBeTrue();
    await other;
    service.reset();
    const back = service.refresh('/other');
    expect(service.firstLoad()).toBeTrue();
    await back;
    expect(service.firstLoad()).toBeFalse();
  });

  it('ends the first load also when the check fails', async () => {
    (window as any).promptops.getGitStatus = () => Promise.reject(new Error('x'));
    await service.refresh('/ws');
    expect(service.firstLoad()).toBeFalse();
  });
});
