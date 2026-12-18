"""Attempt-local approved guidance. No provider argument participates in a filesystem lookup."""
import hashlib
import json
import os
import stat


class SkillReader:
    def __init__(self, path, digest):
        self.cards = []
        self.documents = {}
        self.remaining = 0
        if digest is None:
            return
        try:
            with open(path.with_name('workflow-skills.json'), 'rb',
                      opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as resource:
                info = os.fstat(resource.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
                    raise ValueError
                raw = resource.read(2 * 1024 * 1024)
                if resource.read(1) or hashlib.sha256(raw).hexdigest() != digest:
                    raise ValueError
            for skill in json.loads(raw):
                name = skill['name']
                keys = []
                for doc in skill['documents']:
                    key = doc['key']
                    data = doc['text'].encode()
                    if len(data) != doc['bytes'] or hashlib.sha256(data).hexdigest() != doc['sha256']:
                        raise ValueError
                    self.documents[name, key] = doc
                    keys.append(key)
                self.cards.append(dict(name=name, description=skill['description'], keys=keys))
        except (OSError, KeyError, TypeError, ValueError, AttributeError):
            raise ValueError('skill_integrity') from None
        self.remaining = 6 if self.documents else 0

    def read(self, query):
        if not self.remaining:
            raise ValueError('unavailable or exhausted skill allowance')
        if not isinstance(query, dict) or set(query) != {'name', 'key'} or not all(isinstance(s, str) for s in query.values()):
            raise ValueError('invalid skill query')
        self.remaining -= 1
        doc = self.documents.get((query['name'], query['key']))
        if doc is None:
            return dict(kind='skill_unavailable', available=self.cards, remainingLoads=self.remaining)
        return dict(kind='guidance', **query, text=doc['text'], sha256=doc['sha256'], remainingLoads=self.remaining)
