/** Installed in each exchange as plain JavaScript; Git for Windows invokes the same Node script. */
export const runGitHookScript = String.raw`
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const allowed = process.argv[2];
const git = args => execFileSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
const reject = message => { console.error('omem: ' + message); process.exit(1); };
for (const line of readFileSync(0, 'utf8').trim().split('\n')) {
  const [old, next, ref] = line.split(' ');
  if (ref !== allowed) reject('只能更新本次运行的分支 ' + allowed);
  if (/^0+$/.test(next)) reject('不允许删除分支');
  if (/^0+$/.test(old)) reject('不允许创建其他引用');
  try { git(['merge-base', '--is-ancestor', old, next]); }
  catch { reject('不允许非快进推送'); }
  // Check every added commit, including temporary files removed in a later commit and merge parents.
  for (const commit of git(['rev-list', old + '..' + next]).trim().split('\n').filter(Boolean)) {
    if (/Co-authored-by/i.test(git(['show', '-s', '--format=%B', commit])))
      reject('提交信息包含 Co-authored-by，请移除自动署名后再推送');
    const paths = git(['ls-tree', '-r', '-z', '--name-only', commit]).split('\0');
    if (paths.some(path => path.startsWith('.review-tmp/')))
      reject('提交包含 .review-tmp/ 下的工作区临时文件，请从提交中移除');
  }
}
`;
