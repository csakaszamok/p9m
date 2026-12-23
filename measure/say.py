# The results as annotations: readable without signing in. Packed, in parts of under 4 kB, ten a step
import base64, glob, lzma, os, sys
step = int(sys.argv[1]); per = 3800
data = ''.join(f'##### {f}\n{open(f, errors="replace").read()}' for f in sorted(glob.glob('measure/out/*.txt')))
b = base64.b85encode(lzma.compress(data.encode(), preset=9)).decode()
parts = [b[i:i + per] for i in range(0, len(b), per)]
print(f'{len(data)} characters, {len(parts)} parts')
for i in range(step * 10, min(step * 10 + 10, len(parts))):
    p = parts[i].replace('%', '%25')
    print(f'::notice title=part {i + 1} of {len(parts)}::{p}')
