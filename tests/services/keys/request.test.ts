import { describe, expect, it } from 'vitest'
import { askOf, repoOf } from '../../../services/keys/request'

describe('askOf', () => {
  it('reads what git sends to clone and to fetch, in one form', () => {
    expect(askOf('GET', '/github/Alice/Shop.git/info/refs?service=git-upload-pack')).toEqual({ repo: 'alice/shop', write: false, path: '/alice/shop.git/info/refs?service=git-upload-pack' })
    expect(askOf('GET', '/github/alice/shop/info/refs?service=git-upload-pack')).toEqual({ repo: 'alice/shop', write: false, path: '/alice/shop.git/info/refs?service=git-upload-pack' })
    expect(askOf('POST', '/github/alice/my.site/git-upload-pack')).toEqual({ repo: 'alice/my.site', write: false, path: '/alice/my.site.git/git-upload-pack' })
  })
  it('what git sends to push is told apart', () => {
    expect(askOf('GET', '/github/Alice/Shop/info/refs?service=git-receive-pack')).toEqual({ repo: 'alice/shop', write: true, path: '/alice/shop.git/info/refs?service=git-receive-pack' })
    expect(askOf('POST', '/github/alice/shop.git/git-receive-pack')).toEqual({ repo: 'alice/shop', write: true, path: '/alice/shop.git/git-receive-pack' })
  })
  it.each([
    [400, 'GET', '/github/alice/../info/refs?service=git-upload-pack'], [400, 'GET', '/github/alice/./info/refs'],
    [400, 'GET', '/github//alice/shop/info/refs'], [400, 'GET', '/github/alice/shop%2f..%2fx/info/refs?service=git-upload-pack'],
    [400, 'GET', '/github/alice\\shop/info/refs'], [400, 'GET', 'http://github.com/alice/shop/info/refs'], [400, 'CONNECT', 'github.com:443'],
    [400, 'GET', '/github/alice/..git/info/refs?service=git-upload-pack'],
    [404, 'GET', '/github/-alice/shop/info/refs'], [404, 'GET', `/github/${'a'.repeat(40)}/shop/info/refs`], [404, 'GET', `/github/alice/${'a'.repeat(101)}/info/refs`],
    [404, 'GET', '/'], [404, 'GET', '/alice/shop'], [404, 'GET', '/github/alice/shop/settings'], [404, 'GET', '/github/alice/shop.git/objects/ab/cd'],
    [404, 'POST', '/github/alice/shop.git/info/lfs/objects/batch'], [404, 'GET', '/github/alice/shop/info/refs/'],
    [403, 'GET', '/github/alice/shop/info/refs'], [403, 'GET', '/github/alice/shop/info/refs?service=git-upload-pack&x=1'],
    [403, 'GET', '/github/alice/shop/info/refs?service=git-upload-pack&service=git-receive-pack'], [403, 'GET', '/github/alice/shop/info/refs?service=git%2Dreceive-pack'],
    [403, 'POST', '/github/alice/shop/git-upload-pack?x'],
    [403, 'POST', '/github/alice/shop/git-receive-pack?x'], [403, 'GET', '/github/alice/shop/info/refs?service=git-receive-pack&x=1'],
    [405, 'POST', '/github/alice/shop/info/refs?service=git-upload-pack'], [405, 'GET', '/github/alice/shop/git-upload-pack'], [405, 'PUT', '/github/alice/shop/git-receive-pack'],
  ])('%i: %s %s', (status, method, url) => expect(askOf(method, url)).toMatchObject({ status, error: expect.any(String) }))
})

it('repoOf: a name as it is typed, in the form it is compared in', () => {
  expect(['Alice/Shop', 'alice/shop.git', 'a/b.c_d-e', 'Alice_corp/shop'].map(repoOf)).toEqual(['alice/shop', 'alice/shop', 'a/b.c_d-e', 'alice_corp/shop'])
  expect(['alice', 'alice/', '/shop', 'a/b/c', 'https://github.com/a/b', 'a/..', 'a/.', 'a/...git', 'a b/c', 'a/b\n', '', '_a/b'].map(repoOf)).toEqual(Array(12).fill(null))
})
