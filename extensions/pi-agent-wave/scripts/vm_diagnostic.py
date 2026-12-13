"""Only these broker errors can cross the provider and settlement boundaries."""
import re


PROVIDER_FAILURE = re.compile(
    r'VM provider (?:HTTP (?:[45][0-9]{2}|429 rate limited|400 unsupported model|400 check Claude headers|403 access denied)|stream failed|request failed)'
)
