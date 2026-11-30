# 生成得物平台的对拍真值（tests/golden/dewu/*.json）。
#
# 上游是本地私有工程 DewuApis（默认 ~/Documents/workspace/DewuApis，可用 DEWUAPIS_HOME 覆盖）。
# 它的 assets/ 里有设备会话材料与真实手机号，不进公开仓库；这里用上游 Python 作
# 签名 oracle，只生成**合成输入**的对拍真值（合成 uuid / 合成手机号 / 合成会话材料）。
# 真实 wire 语料（wire-pairs.json 等）的逐字节对拍在 tests/dewu.test.ts 里做，
# 该测试在本机（有 DEWUAPIS_HOME）运行、CI 上跳过。
#
# 用法：python3 scripts/golden/dewu/gen.py
import json
import os
import random
import sys
from pathlib import Path

DEWU = Path(os.environ.get('DEWUAPIS_HOME', str(Path.home() / 'Documents/workspace/DewuApis')))
sys.path.insert(0, str(DEWU))

# 合成设备数据：不是任何真实设备的 uuid / 会话材料
UUID = 'f13a7c2e9b04d5a8'
MODEL = 'M610BD'

from dewu_utils import dhw, ltk, sign  # noqa: E402

# dhw 的 msg 盐 = 'bcd66d' + uuid[0:10]，上游模块级绑定了真实设备 uuid；
# 换成合成 uuid 再生成真值（TS 侧按 uuid[:10] 传参）。
dhw._UUID = UUID
dhw._SALT16 = b'bcd66d' + UUID[:10].encode()

OUT = Path(__file__).resolve().parents[3] / 'tests' / 'golden' / 'dewu'
rng = random.Random(20261129)

W = ltk.W_AL


def w_hex(n):
    return ''.join(rng.choice('0123456789abcdef') for _ in range(n))


def gen_newsign_get():
    cases = [
        ({}, '1795794662650'),
        ({'scenes': '0'}, '1795794679035'),
        ({'webUserAgent': '', 'ipvx': '', 'isNewInstall': '0'}, '1795794679170'),
        ({'abAIProfile': '1', 'abIdeaEntry592': '1', 'abAiTryonAlbumV598': '1'}, '1795794679208'),
        ({'configId': '2'}, '1795794679673'),
        ({'routerVersion': '725'}, '1795794679535'),
        ({'scene': 'photo_search'}, '1795794679912'),
        ({'ts': '1795794667053'}, '1795794682718'),
        # 键序打乱、空值、长值：canonical 按 ASCII 键序重排
        ({'zLast': 'zz', 'aFirst': '', 'mid': 'hello world'}, '1795824500001'),
        ({'keyword': '球鞋', 'limit': '20', 'sort': 'general'}, '1795824500002'),
        ({'v': '6.4.5', 'platform': 'android', 'loginToken': ''}, '1795824500003'),
        ({'ts': '0'}, '1795824500004'),
        ({'q': 'a=b&c=d', 'empty': ''}, '1795824500005'),
        ({'page': '1', 'size': '40', 'type': 'goods'}, '1795824500006'),
    ]
    out = []
    for query, ts in cases:
        s, canon, b64 = sign.new_sign_query(query, ts, UUID)
        out.append({'query': query, 'ts': ts, 'uuid': UUID, 'newSign': s, 'canonical': canon, 'b64': b64})
    return out


def gen_newsign_post():
    bodies = [
        # ice/shopping 形态：嵌套 abTest 数组 + extMap 混合类型 + 布尔 + 数字
        {
            'abTest': [{'name': 'Commodity_subject', 'value': '2'}, {'name': 'Commodity_chuanda', 'value': '1'}],
            'activeStatus': 0,
            'customerState': 2,
            'extInfo': {'lastRecNum': '20', 'lastVideoPos': '[]', 'lastAILabelPos': '[]'},
            'extMap': {'goodAdvCount': 0, 'couponPositionType': '1', 'lastVisitTime': 1795824500000},
            'homeVersion': 1,
            'isHideModel': False,
            'lastBrandingId': '931',
            'lastId': '1',
            'limit': 20,
            'loginToken': '',
            'newbieType': 2,
            'platform': 'android',
            'refreshFlag': False,
            'timestamp': '1795824500000',
            'v': '6.4.5',
        },
        # 简单扁平 body（unionLogin / getVisitorUserId 形态）
        {
            'cipherParam': 'userName',
            'code': '123456',
            'countryCode': 86,
            'loginToken': '',
            'platform': 'android',
            'timestamp': '1795824500001',
            'type': 'code',
            'userName': 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6_1',
            'v': '6.4.5',
        },
        # 布尔 true、嵌套 dict、列表含数字与字符串
        {
            'flag': True,
            'nested': {'k': 'v', 'n': 3.5},
            'list': [1, 'two', 3],
            'platform': 'android',
            'timestamp': '1795824500002',
            'v': '6.4.5',
        },
    ]
    out = []
    for body in bodies:
        s, canon, b64 = sign.new_sign(body, UUID)
        out.append({'body': body, 'uuid': UUID, 'newSign': s, 'canonical': canon, 'b64': b64})
    return out


def gen_sign594():
    out = []
    for i in range(15):
        m = {
            'typeId': str(rng.randint(1, 9)),
            'riskTypeId': str(rng.randint(1, 3)),
            'mobile': w_hex(64) + '_1',
            'cipherParam': 'mobile',
            'countryCode': '86',
        }
        if i % 3 == 0:
            m['loginToken'] = ''
        if i % 5 == 0:
            m['extra'] = 'value'
        out.append({'map': m, 'uuid': UUID, 'sign': sign.form_sign(m, uuid=UUID)})
    return out


def gen_mobile():
    phones = ['10000000001', '13800138000', '19999999999', '1234567890', '123456789012345', '10000000000000000']
    out = {p: sign.mobile_cipher(p) for p in phones}
    out[''] = '_1'
    return out


def gen_ltk():
    out = {'transform': [], 'ltk': [], 'b62': []}
    # 线性变换（40×40 矩阵）：14 个合成 CAT。
    # 完整 41 字符 ltk 的合成真值给不出来：第 41 位查 ci-z1-c40.json（只收了 40 个
    # 线上实拍 TRN 前缀），合成输入几乎不可能命中；全链对拍在 tests/dewu.test.ts 的
    # wire 语料组（本机运行、CI 跳过）里做。
    for _ in range(14):
        cat = ''.join(rng.choice(W) for _ in range(40))
        out['transform'].append({'cat40': cat, 'trn40': ltk.transform(cat)})
    # b62 边界
    for n in [0, 1, 61, 62, 3843, 3844, 2**63 - 1]:
        out['b62'].append({'n': str(n), 'minlen': 11, 'b62': ltk.b62(n, 11)})
    return out


def gen_dhw():
    out = []
    for canon_len in (89, 120, 40, 256):
        canon = ''.join(rng.choice('0123456789abcdef') for _ in range(canon_len))
        ks = bytes(rng.randrange(256) for _ in range(131))
        blk128 = bytes(rng.randrange(256) for _ in range(128))
        tbl16 = bytes(rng.randrange(256) for _ in range(16))
        p1, p2 = rng.getrandbits(32), rng.getrandbits(32)
        out.append({
            'canon': canon, 'uuid': UUID, 'ks_hex': ks.hex(), 'blk128_hex': blk128.hex(), 'tbl16_hex': tbl16.hex(),
            'p1': p1, 'p2': p2,
            'ins_after': [7, 10, 16, 21],
            'dhw': dhw.dhw_full(canon, ks, blk128, tbl16, p1, p2),
        })
    return out


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    files = {
        'newsign-get.json': gen_newsign_get(),
        'newsign-post.json': gen_newsign_post(),
        'sign594.json': gen_sign594(),
        'mobile.json': gen_mobile(),
        'ltk.json': gen_ltk(),
        'dhw.json': gen_dhw(),
    }
    for name, data in files.items():
        (OUT / name).write_text(json.dumps(data, ensure_ascii=False, indent=1) + '\n')
        print(f'{name}: {len(data) if isinstance(data, list) else "ok"}')


if __name__ == '__main__':
    main()
